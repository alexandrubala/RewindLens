// SIMULATED. The vendor's in-memory control plane (`virtax/testing`) answers the SDK. It has no machines, so this file
// plays their insides: the real service program runs here, in the test's own process, once per machine. A fork is led to
// the source's state by doing its jobs again, and is then given the source's process id and instance id, as if it had
// carried on. That is made up. It shows what the diagnosis does with such machines, and nothing about Virtax.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { connect, VirtaxError, type Client, type Machine } from "virtax";
import { control, type Control } from "virtax/testing";
import { REPLAY_COMMAND, type Job } from "../../src/causal/lab.ts";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { IDLE, READER } from "../../src/providers/virtax/disk-contents.ts";
import { VirtaxLab, type VirtaxLabOptions } from "../../src/providers/virtax/virtax-lab.ts";
import { ROOT } from "./index.ts";

export const IMAGE = DEFAULT_IMAGE;

interface Identity {
  readonly instance: string;
  readonly pid: number;
}
export interface Service {
  run(job: Job): Promise<any>;
}
export const { createService } = (await import(pathToFileURL(join(ROOT, "fixtures/rewind/service.mjs")).href)) as {
  createService(app: string, identity?: Identity): Promise<Service>;
};

export interface Faults {
  /** Forks boot again: nothing of the source's memory is there. */
  readonly coldForks?: boolean;
  /** Forks have the right state in another process, as after a restore from a file. */
  readonly otherProcess?: boolean;
  /** Forks and source go on sharing one memory. */
  readonly sharedMemory?: boolean;
  /** Machines whose name this matches never run. */
  readonly neverRuns?: RegExp;
  /** Boot disks whose name this matches cannot be removed. */
  readonly keepsDisk?: RegExp;
  readonly answer?: (output: string) => string;
  /** The folder that plays the disk of a machine which only reads it, asked for by the machine's name at each reading. */
  readonly files?: (machine: string) => string;
}

interface Simulated {
  service: Service;
  readonly app: string;
  readonly identity: Identity;
  readonly jobs: Job[];
}

export interface SimulatedApplications {
  readonly client: Client;
  readonly fake: Control;
  /** Every machine ever made, as the cluster described it. */
  readonly created: Machine[];
  /** Most machines that existed at one time. */
  readonly most: () => number;
}

export function altered<Target extends object>(target: Target, changes: Partial<Record<keyof Target, unknown>>): Target {
  return new Proxy(target, {
    get(from, key) {
      if (Object.hasOwn(changes, key)) return changes[key as keyof Target];
      const value: unknown = Reflect.get(from, key, from);
      return typeof value === "function" ? value.bind(from) : value;
    },
  });
}

/** The command that would run in a machine, on this computer, with a folder in the place of the machine's root. */
const reading = async (command: readonly string[], root: string): Promise<{ output: string; errors: string; code: number }> =>
  await new Promise((resolve) => {
    const [, ...args] = command.map((word) => (word === "/" ? root : word));
    execFile(process.execPath, args, (error, output, errors) => resolve({ output, errors, code: error === null ? 0 : Number(error.code) }));
  });

export async function simulatedApplications(t: TestContext, faults: Faults = {}): Promise<SimulatedApplications> {
  const machines = new Map<string, Simulated>();
  const points = new Map<string, Simulated>();
  const created: Machine[] = [];
  let pids = 100;
  let most = 0;
  const boot = async (app: string, identity: Identity = { instance: crypto.randomUUID(), pid: pids++ }): Promise<Simulated> => ({
    service: await createService(app, identity),
    app,
    identity,
    jobs: [],
  });

  const fake = await control({
    exec: async ({ machine, command, input }) => {
      if (command[2] === READER) return await reading(command, faults.files!(created.find(({ id }) => id === machine)!.name!));
      assert.deepEqual(command, REPLAY_COMMAND);
      const { job } = JSON.parse(Buffer.from(input).toString("utf8")) as { job: Job };
      const simulated = machines.get(machine)!;
      if (job.events.length > 0 || job.patch !== null) simulated.jobs.push(job);
      const output = `\nREWIND-REPLAY ${job.nonce} ${JSON.stringify(await simulated.service.run(job))}\n`;
      return { output: faults.answer?.(output) ?? output, code: 0 };
    },
  });
  const real = await connect({ endpoint: "api.virtax.example", apiKey: "not-a-key" });
  t.after(async () => {
    await real.close();
    await fake.close();
  });

  const machine = altered(real.machine, {
    create: async (options: { name: string; from: { point?: string }; args?: string[] }) => {
      const made = await (real.machine.create as (options: unknown) => Promise<{ id: string }>)(options);
      created.push(await real.machine.get(made.id as `mch_${string}`));
      most = Math.max(most, fake.state["machines"].size);
      if (faults.neverRuns?.test(options.name)) Object.assign(fake.state["machines"].get(made.id), { phase: "PHASE_STOPPED", waiting: "no worker has room" });
      if (options.args?.at(-1) === IDLE.at(-1)) return made;
      if (options.from.point === undefined) machines.set(made.id, await boot(options.args!.at(-1)!));
      else {
        const from = points.get(options.from.point)!;
        const fork = faults.sharedMemory ? from : await boot(from.app, faults.otherProcess || faults.coldForks ? undefined : from.identity);
        if (!faults.sharedMemory && !faults.coldForks) for (const job of [...from.jobs]) await fork.service.run(job);
        machines.set(made.id, fork);
      }
      return made;
    },
    capture: async (source: { id: string }, described: object) => {
      const point = await real.machine.capture(source.id as `mch_${string}`, described);
      const from = machines.get(source.id)!;
      points.set(point.id, faults.sharedMemory ? from : { ...from, jobs: [...from.jobs] });
      return point;
    },
    // Stricter than the vendor's fake: what is still wanted running is not there to be removed.
    remove: async (gone: { id: string }) => {
      if (fake.state["machines"].get(gone.id)?.wanted !== "PHASE_STOPPED") {
        throw new VirtaxError({ class: "conflict", code: "wrong-phase", phase: "running", message: "the machine cannot do this in the phase it is in" });
      }
      return await real.machine.remove(gone.id as `mch_${string}`);
    },
  });
  const disk = altered(real.disk, {
    remove: async (gone: { id: string; name?: string }) => {
      if (faults.keepsDisk?.test(gone.name ?? "")) throw new Error("the disk is held");
      return await real.disk.remove(gone.id as `dsk_${string}`);
    },
  });
  return { client: altered(real, { machine, disk }), fake, created, most: () => most };
}

export const labOn = ({ client }: SimulatedApplications, options: Partial<VirtaxLabOptions> = {}): VirtaxLab =>
  new VirtaxLab({ client, cluster: "vendor-fake", image: IMAGE, runId: "diagnosis-1", waitMs: 10_000, retryMs: 2000, ...options });
