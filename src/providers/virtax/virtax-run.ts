import { setTimeout as sleep } from "node:timers/promises";
import { failed, type Client, type Disk, type Machine, type Network, type OciMachine, type OciPoint } from "virtax";
import type { CleanupReceipt, ExecResult } from "../provider.ts";
import { assertProven } from "./proven-image.ts";

export const RUN_LABEL = "forklab-run";
export const NET = "eth0";
/** Every operation inside a machine is done as one user, so files and commands agree on who owns what. */
export const AS_ROOT = { user: "root" } as const;

/** Refusals the Virtax docs answer with "ask again a moment later". Nothing was made or removed when one comes back. */
const MOMENTARY = ["wrong-phase", "not-ready", "disk-not-let-go", "disk-in-use", "network-in-use"];

export interface Resource {
  readonly type: "network" | "disk" | "machine" | "point";
  readonly id: string;
  readonly name: string;
}

/** One measurement by this client's clock, the way to the cluster and back included. */
export interface Timing {
  readonly operation: string;
  readonly ms: number;
}

/** What the cluster says an image reference stood for. A tag can move, a digest cannot. */
export interface ResolvedImage {
  readonly reference: string | null;
  readonly digest: string | null;
}

export interface Observer {
  /** Told as soon as the cluster has answered with an id, before any wait, so that a crash still leaves a trace. */
  created?(resource: Resource): void;
  timed?(timing: Timing): void;
  image?(image: ResolvedImage): void;
  /** Why a machine does not run yet, in the cluster's own words. */
  waiting?(machine: string, why: string): void;
}

export interface VirtaxRunOptions {
  readonly client: Client;
  /** Unique to this run. Everything made carries it as a label, and cleanup removes only what carries it. */
  readonly runId: string;
  /** Longest wait for one machine, disk or point. The SDK's own waits have no limit. */
  readonly waitMs?: number;
  /** How long a momentary refusal is asked again. */
  readonly retryMs?: number;
  readonly observe?: Observer;
  /** Gives up waiting. Cleanup does not listen to it. */
  readonly signal?: AbortSignal;
  /**
   * What the image stood for when the smoke test passed, or null where the cluster did not say. No machine boots from
   * anything else then. Left out where no proof is spoken of, as by the smoke test, which makes it.
   */
  readonly provenDigest?: string | null;
}

/**
 * The machines, disks, points and network of one run on Virtax. The live smoke test and the checkout experiment both go
 * through here, so what the first proves about capture and fork holds for the code the second uses.
 */
export class VirtaxRun {
  readonly labels: Readonly<Record<string, string>>;
  readonly #client: Client;
  readonly #waitMs: number;
  readonly #retryMs: number;
  readonly #observe: Observer;
  readonly #signal: AbortSignal | undefined;
  readonly #provenDigest: string | null | undefined;
  /** Being made or made. Machines that boot at the same time wait for the same one. */
  #network: Promise<Network> | undefined;

  constructor(options: VirtaxRunOptions) {
    this.#client = options.client;
    this.labels = { [RUN_LABEL]: options.runId };
    this.#waitMs = options.waitMs ?? 120_000;
    this.#retryMs = options.retryMs ?? 30_000;
    this.#observe = options.observe ?? {};
    this.#signal = options.signal;
    this.#provenDigest = options.provenDigest;
  }

  /** Boots a machine from an OCI image, on the run's own network and with no way out. */
  async boot(name: string, image: string, command: readonly string[]): Promise<OciMachine> {
    const client = this.#client;
    await this.#ownNetwork();
    // `image.oci(reference)` may answer with a disk made before, by someone else. This one is always the run's own.
    const disk = await this.#disk(`${name}.image-disk`, () => client.disk.fromImage(image, this.#named(`${name}-boot`)));
    const from = await client.image.oci(disk, { signal: this.#deadline() });
    const digest = from.digest ?? null;
    this.#observe.image?.({ reference: from.reference ?? null, digest });
    if (this.#provenDigest !== undefined) assertProven(image, digest, this.#provenDigest);
    const [program, ...args] = command;
    if (program === undefined) throw new Error(`machine ${name} was given no command`);
    const devices = [await this.#net()];
    return await this.#start(name, () => client.machine.create({ ...this.#named(name), from, command: [program], args, devices }));
  }

  /** Captures memory, processors and disks at one instant, and waits until any worker could start from it. */
  async capture(machine: Machine, name: string): Promise<OciPoint> {
    const point = await this.#timed(`${name}.capture`, () =>
      this.#patiently(() => this.#client.machine.capture(machine, this.#named(name))),
    );
    this.#created("point", point);
    const ready = await this.#timed(`${name}.ready`, () => this.#client.waitForReady(point, { signal: this.#deadline() }));
    if (ready.kind !== "oci") throw new Error(`point ${ready.id} is not of an oci machine`);
    return ready;
  }

  /** Starts a machine that carries on from the point, on a copy of the point's frozen boot disk that is its own. */
  async fork(point: OciPoint, name: string): Promise<OciMachine> {
    const client = this.#client;
    const frozen = point.disks["boot"];
    if (frozen === undefined) throw new Error(`point ${point.id} has no boot disk`);
    // Copied here and not by `image.point`, so that the copy carries the run's label and cleanup can find it.
    const disk = await this.#disk(`${name}.disk-copy`, () => this.#patiently(() => client.disk.copy(frozen, this.#named(`${name}-boot`))));
    const from = await client.image.point(point, { disk, signal: this.#deadline() });
    const devices = [await this.#net()];
    return await this.#start(name, () => client.machine.create({ ...this.#named(name), from, devices }));
  }

  async exec(machine: Machine, command: readonly string[], options: { input?: string; cwd?: string; timeoutMs: number }): Promise<ExecResult> {
    if (machine.kind !== "oci") throw new Error(`machine ${machine.id} is not an oci machine`);
    const started = performance.now();
    const ran = await this.#client.machine.exec(machine, command, {
      ...AS_ROOT,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      input: options.input ?? "",
      timeout: Math.ceil(options.timeoutMs / 1000),
      // The machine ends the command itself. This only frees the caller should the connection hang.
      signal: AbortSignal.timeout(options.timeoutMs + 10_000),
    });
    const decoder = new TextDecoder();
    return {
      code: ran.code,
      stdout: decoder.decode(ran.output),
      stderr: decoder.decode(ran.errors),
      // The SDK answers 128 for a command that any signal ended, so at or after the limit it is taken for a timeout.
      timedOut: ran.code === 128 && performance.now() - started >= options.timeoutMs,
    };
  }

  /**
   * Finds what to remove by the run's label and not by what this object remembers, so a machine whose creation ended in
   * `outcome-unknown` is found too. The label is checked again on each thing before it is removed, and the cluster is
   * asked once more at the end: what it still lists is reported as left.
   */
  async cleanup(): Promise<CleanupReceipt> {
    const client = this.#client;
    const labels = this.labels;
    const removed: string[] = [];
    const left = new Map<string, string>();
    const sweep = async <Thing extends Labelled>(kind: string, list: () => Promise<Thing[]>, remove: (thing: Thing) => Promise<unknown>) => {
      for (const thing of await this.#own(kind, list, left)) {
        try {
          await this.#patiently(() => remove(thing), "or while the cluster cannot answer");
          removed.push(thing.id);
        } catch (error) {
          // Gone already, as after a removal whose answer was lost.
          if (failed(error, "missing")) removed.push(thing.id);
          else left.set(thing.id, messageOf(error));
        }
      }
    };
    const machines = () => client.machine.list({ labels });
    const points = () => client.point.list({ labels });
    const networks = () => client.network.list({ labels });
    await sweep("machine", machines, async (machine) => {
      // A machine its worker cannot start is `stopped` and still wanted `running`: it has to be stopped as well.
      if (machine.phase !== "stopped" || machine.wanted !== "stopped") {
        await client.machine.stop(machine, { force: true, wait: true, signal: AbortSignal.timeout(this.#waitMs) });
      }
      await client.machine.remove(machine);
    });
    await sweep("point", points, (point) => client.point.remove(point));
    // A point's own frozen disks go with it, so only the run's boot disks are left by now.
    await sweep("disk", () => client.disk.list({ labels, frozen: false }), (disk) => client.disk.remove(disk));
    await sweep("network", networks, (network) => client.network.remove(network));

    const listings: [string, () => Promise<Labelled[]>][] = [
      ["machine", machines],
      ["point", points],
      ["disk", () => client.disk.list({ labels })],
      ["network", networks],
    ];
    for (const [kind, list] of listings) {
      for (const { id } of await this.#own(kind, list, left)) {
        if (!left.has(id)) left.set(id, `the cluster still lists this ${kind} after its removal`);
      }
    }
    return { removed: removed.filter((id) => !left.has(id)), left: [...left].map(([id, why]) => ({ id, why })) };
  }

  /** Lists what carries the run's label. A server that ignored the filter must not cost anyone a machine. */
  async #own<Thing extends Labelled>(kind: string, list: () => Promise<Thing[]>, left: Map<string, string>): Promise<Thing[]> {
    const wanted = this.labels[RUN_LABEL];
    try {
      return (await this.#patiently(list, "or while the cluster cannot answer")).filter((thing) => thing.labels?.[RUN_LABEL] === wanted);
    } catch (error) {
      left.set(`any ${kind} labelled ${RUN_LABEL}=${wanted}`, messageOf(error));
      return [];
    }
  }

  async #disk(operation: string, make: () => Promise<Disk>): Promise<Disk> {
    return await this.#timed(operation, async () => {
      const disk = await make();
      this.#created("disk", disk);
      return await this.#client.waitForReady(disk, { signal: this.#deadline() });
    });
  }

  async #start(name: string, create: () => Promise<OciMachine>): Promise<OciMachine> {
    return await this.#timed(`${name}.start`, async () => {
      // Not asked again when it fails: after `outcome-unknown` a second call could make a second machine.
      const machine = await create();
      this.#created("machine", machine);
      return await this.#untilRunning(machine, name);
    });
  }

  /** Follows the machine and not only its phase, so that a failure says what the cluster says. */
  async #untilRunning(machine: OciMachine, name: string): Promise<OciMachine> {
    const signal = this.#deadline();
    let why: string | undefined;
    try {
      for await (const now of this.#client.machine.watch(machine, { signal })) {
        if (now.waiting !== undefined && now.waiting !== why) this.#observe.waiting?.(now.id, now.waiting);
        why = now.waiting ?? why;
        if (now.phase === "running" && now.kind === "oci") return now;
        if (now.calledOff !== undefined) throw new Error(`machine ${name} (${now.id}) was called off: ${now.calledOff.why}`);
        if (now.phase === "stopped" && now.wanted === "stopped") {
          const ended = now.kind === "oci" && now.ended !== undefined ? ` (${JSON.stringify(now.ended)})` : "";
          throw new Error(`machine ${name} (${now.id}) stopped by itself${ended}`);
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    this.#signal?.throwIfAborted();
    // Its reason can change without an event, so it is read once more.
    const last = await this.#client.machine.get(machine).catch(() => undefined);
    const reason = last?.waiting ?? why;
    throw new Error(
      `machine ${name} (${machine.id}) did not run within ${this.#waitMs} ms; ` +
        (reason === undefined ? "the cluster gives no reason" : `the cluster says: ${reason}`),
    );
  }

  /** Asks again for a while when the refusal is one that passes by itself. */
  async #patiently<Result>(ask: () => Promise<Result>, alsoUnavailable?: "or while the cluster cannot answer"): Promise<Result> {
    const deadline = performance.now() + this.#retryMs;
    for (let pause = 100; ; pause = Math.min(pause * 2, 2000)) {
      try {
        return await ask();
      } catch (error) {
        const passes = failed(error) && (MOMENTARY.includes(error.failure.code) || (alsoUnavailable && error.failure.class === "unavailable"));
        if (!passes || performance.now() + pause > deadline) throw error;
        await sleep(pause);
      }
    }
  }

  async #timed<Result>(operation: string, work: () => Promise<Result>): Promise<Result> {
    this.#signal?.throwIfAborted();
    const started = performance.now();
    const result = await work();
    this.#observe.timed?.({ operation, ms: Math.round((performance.now() - started) * 10) / 10 });
    return result;
  }

  #created(type: Resource["type"], thing: { id: string; name?: string | undefined }): void {
    this.#observe.created?.({ type, id: thing.id, name: thing.name ?? "" });
  }

  #named(name: string): { name: string; labels: Readonly<Record<string, string>> } {
    return { name: `forklab-${name}`, labels: this.labels };
  }

  /** One for the whole run, however many ask at once. One that could not be made is asked for again by the next boot. */
  async #ownNetwork(): Promise<Network> {
    const make = async () => {
      const network = await this.#timed("network.create", () => this.#client.network.create(this.#named("net")));
      this.#created("network", network);
      return network;
    };
    const asked = (this.#network ??= make());
    try {
      return await asked;
    } catch (error) {
      if (this.#network === asked) this.#network = undefined;
      throw error;
    }
  }

  /** Nothing goes out. A fork does not take this over from its point, so every machine has to be given it again. */
  async #net() {
    if (this.#network === undefined) throw new Error("nothing has been provisioned yet");
    return this.#client.machine.device.net({ name: NET, network: await this.#network, egress: false });
  }

  #deadline(): AbortSignal {
    const limit = AbortSignal.timeout(this.#waitMs);
    return this.#signal === undefined ? limit : AbortSignal.any([limit, this.#signal]);
  }
}

interface Labelled {
  readonly id: string;
  readonly labels?: Readonly<Record<string, string>> | undefined;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
