// SIMULATED. The vendor's in-memory control plane (`virtax/testing`) answers the SDK, and this file plays the insides of
// the machines, which that control plane does not have: a counter "in memory", a marker "on disk", and what a fork
// inherits of them. It shows that the smoke test asks, compares and cleans up as it should. It shows nothing about Virtax.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { connect, VirtaxError, type Client } from "virtax";
import { control, type Control, type ControlOptions, type FakeEntry, type FakeExec, type FakeRan } from "virtax/testing";
import { eventStream, type ForkLabEvent } from "../../src/experiment/events.ts";
import { identify } from "../../src/live/connection.ts";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { runSmoke, type SmokeBody, type SmokeOptions } from "../../src/live/smoke.ts";
import { answeredBy } from "../../src/providers/virtax/transport.ts";

/** Ways for the simulated cluster to be wrong, each of which the smoke test has to find out. */
export interface Faults {
  /** Forks boot again and do not carry on: a new process, counting from 0. */
  readonly coldForks?: boolean;
  /** Forks restore the number 7 and run another process, as a counter kept in a file would. */
  readonly restoredCounter?: boolean;
  readonly emptyForkDisks?: boolean;
  /** Forks and source go on sharing one memory, or one disk. */
  readonly sharedMemory?: boolean;
  readonly sharedDisks?: boolean;
  /** The network lets something out, whatever the cluster says of its egress. */
  readonly leaks?: "ipv4" | "ipv6" | "name";
  /** Machines reach each other over all networks, or not even on one. */
  readonly reach?: "everybody" | "nobody";
  /** Machines are put on this one's network, whatever network was asked for. Goes by the name. */
  readonly allBeside?: string;
  /** The page cache cannot be dropped, or it is and the marker is still not fetched, or the kernel does not count. */
  readonly cache?: "kept" | "back" | "uncounted";
  /** The machine of this name never runs, for this reason. */
  readonly neverRuns?: { readonly name: string; readonly why: string };
  /** The first captures are refused, as while a disk is still being let go. */
  readonly refusedCaptures?: number;
  readonly answer?: (output: string, job: { nonce: string }) => string;
  /** Removing a point is refused, or is answered as done and does nothing. */
  readonly keepsPoint?: "refuses" | "pretends";
}

interface Memory {
  instance: string;
  counter: number;
  readonly pid: number;
}

export interface SimulatedCluster {
  readonly client: Client;
  readonly fake: Control;
  /** The commands run inside machines so far. */
  readonly ran: FakeExec[];
}

const conflict = (code: "disk-not-let-go" | "wrong-phase", message: string) =>
  new VirtaxError(
    code === "wrong-phase"
      ? { class: "conflict", code, phase: "stopped", message }
      : { class: "conflict", code, disk: "dsk_simulated", worker: "worker-1", message },
  );

/** The same object with some methods replaced. The rest keep their own `this`, private fields included. */
function altered<Target extends object>(target: Target, changes: Partial<Record<keyof Target, unknown>>): Target {
  return new Proxy(target, {
    get(from, key) {
      if (Object.hasOwn(changes, key)) return changes[key as keyof Target];
      const value: unknown = Reflect.get(from, key, from);
      return typeof value === "function" ? value.bind(from) : value;
    },
  });
}

/** Where the control plane comes from. It sees to it that it is closed. */
export type Serve = (t: TestContext, options: Pick<ControlOptions, "exec">) => Promise<{ readonly client: Client; readonly fake: Control }>;

const plain: Serve = async (t, options) => {
  const fake = await control(options);
  const client = await connect({ endpoint: "api.virtax.example", apiKey: "not-a-key" });
  t.after(async () => {
    await client.close();
    await fake.close();
  });
  return { client, fake };
};

export async function simulatedCluster(t: TestContext, faults: Faults = {}, serve: Serve = plain): Promise<SimulatedCluster> {
  const memories = new Map<string, Memory>();
  const points = new Map<string, { memory: Memory; files: Map<string, FakeEntry>; of: string }>();
  const ran: FakeExec[] = [];
  let pids = 100;
  const booted = (): Memory => ({ instance: randomUUID(), counter: 0, pid: pids++ });
  const memoryOf = (machine: string): Memory => {
    if (!memories.has(machine)) memories.set(machine, booted());
    return memories.get(machine)!;
  };

  /** Who has this address, and whether that one is on the asker's network. */
  const at = async (asker: string, host: string) => {
    const all = (await answeredBy(Date.now() + 10_000, () => real.machine.list())).map(({ id, devices }) => ({ id: id as string, net: devices.find((device) => device.kind === "net") }));
    const [from, to] = [all.find(({ id }) => id === asker), all.find(({ net }) => net?.ip === host)];
    return { id: to?.id, together: from?.net?.network === to?.net?.network };
  };
  const reached = async (asker: string, host: string) => {
    const { id, together } = host === "127.0.0.1" ? { id: asker, together: true } : await at(asker, host);
    const connected = id !== undefined && (id === asker || (faults.reach === undefined ? together : faults.reach === "everybody"));
    return { connected, why: connected ? "connected" : "no answer within 3000 ms", said: connected ? memoryOf(id).instance : null };
  };

  const exec = async (asked: FakeExec, files: Map<string, FakeEntry>): Promise<FakeRan> => {
    ran.push(asked);
    assert.deepEqual(asked.command.slice(0, 3), ["node", "--input-type=module", "-e"]);
    const job = JSON.parse(Buffer.from(asked.input).toString("utf8"));
    const memory = memoryOf(asked.machine);
    const first = { ...memory };
    const increments: number[] = [];
    for (let done = 0; done < job.increment; done++) increments.push(++memory.counter);
    if (job.mark !== null) {
      files.set("/forklab", { type: "ENTRY_TYPE_DIRECTORY" });
      files.set(job.marker, { type: "ENTRY_TYPE_FILE", bytes: Buffer.from(job.mark) });
    }
    const stored = files.get(job.marker)?.bytes;
    const found = {
      first,
      increments,
      service: { ...memory },
      marker: stored === undefined ? null : Buffer.from(stored).toString("utf8"),
      pageCacheDropped: faults.cache !== "kept",
      // Also for a marker that is not there, since its directory has to be looked at.
      fetchedBytes: faults.cache === "uncounted" ? null : faults.cache === undefined ? 4096 : 0,
      outside: job.outside === null ? null : {
        ipv4: { connected: faults.leaks === "ipv4", why: "simulated", said: null },
        ipv6: { connected: faults.leaks === "ipv6", why: "simulated", said: null },
        name: { answered: faults.leaks === "name", why: "simulated" },
      },
      reached: await Promise.all(job.reach.map(async ({ name, host }: { name: string; host: string }) => ({ name, ...(await reached(asked.machine, host)) }))),
      network: { addresses: [], nameServers: null },
    };
    const output = `\nFORKLAB-PROBE ${job.nonce} ${JSON.stringify(found)}\n`;
    return { output: faults.answer?.(output, job) ?? output, code: 0 };
  };

  const { client: real, fake } = await serve(t, { exec });

  let refusals = faults.refusedCaptures ?? 0;
  const machine = altered(real.machine, {
    create: async (options: Parameters<Client["machine"]["create"]>[0]) => {
      const beside = faults.allBeside === undefined ? undefined : (await real.machine.list({ name: faults.allBeside }))[0];
      const network = beside?.devices.find((device) => device.kind === "net")?.network;
      const made = await (real.machine.create as (options: unknown) => Promise<{ id: string }>)(network === undefined ? options : { ...options, devices: options.devices!.map((device) => ({ ...device, network })) });
      if ("point" in options.from) {
        const from = points.get(options.from.point)!;
        if (faults.sharedMemory) memories.set(made.id, memoryOf(from.of));
        else if (faults.restoredCounter) memories.set(made.id, { ...booted(), counter: from.memory.counter });
        else if (!faults.coldForks) memories.set(made.id, { ...from.memory });
        if (faults.sharedDisks) fake.state["files"].set(made.id, fake.files(from.of));
        else if (!faults.emptyForkDisks) fake.state["files"].set(made.id, structuredClone(from.files));
      }
      if (faults.neverRuns !== undefined && options.name === faults.neverRuns.name) {
        const record = fake.state["machines"].get(made.id);
        record.phase = "PHASE_STOPPED";
        record.waiting = faults.neverRuns.why;
      }
      return made;
    },
    capture: async (source: { id: string }, described: object) => {
      if (refusals > 0) {
        refusals--;
        throw conflict("disk-not-let-go", "another worker has not let the disk go yet");
      }
      const point = await real.machine.capture(source.id as `mch_${string}`, described);
      points.set(point.id, { memory: { ...memoryOf(source.id) }, files: structuredClone(fake.files(source.id)), of: source.id });
      return point;
    },
    // Stricter than the vendor's fake: what is still wanted running is not there to be removed.
    remove: async (gone: { id: string }) => {
      if (fake.state["machines"].get(gone.id)?.wanted !== "PHASE_STOPPED") throw conflict("wrong-phase", "the machine cannot do this in the phase it is in");
      return await real.machine.remove(gone.id as `mch_${string}`);
    },
  });
  const point = altered(real.point, faults.keepsPoint === undefined ? {} : {
    remove: async () => {
      if (faults.keepsPoint === "refuses") throw new Error("the point is held");
    },
  });
  return { client: altered(real, { machine, point }), fake, ran };
}

export async function smokeOn(
  { client }: SimulatedCluster,
  options: Partial<Pick<SmokeOptions, "runId" | "waitMs" | "retryMs" | "callMs" | "signal">> = {},
): Promise<{ body: SmokeBody; events: ForkLabEvent[] }> {
  const events: ForkLabEvent[] = [];
  const runId = options.runId ?? "smoke-1";
  const info = { kind: "virtax", label: "SIMULATED", live: false, capturesMemory: false } as const;
  const body = await runSmoke({
    connection: await identify(client, "0".repeat(64)),
    image: DEFAULT_IMAGE,
    emit: eventStream({ runId, provider: info }, [(event) => events.push(event)]),
    waitMs: 10_000,
    retryMs: 5_000,
    execTimeoutMs: 10_000,
    ...options,
    runId,
  });
  return { body, events };
}

export async function inventory(client: Client): Promise<string[]> {
  const lists = await Promise.all([client.machine.list(), client.point.list(), client.disk.list(), client.network.list()]);
  return lists.flat().map(({ id }) => id).sort();
}
