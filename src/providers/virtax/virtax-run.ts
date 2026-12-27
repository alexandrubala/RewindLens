import { setTimeout as sleep } from "node:timers/promises";
import type { Client, Disk, Machine, Network, OciImage, OciMachine, OciPoint, Point } from "virtax";
import type { Deadline } from "../../core/deadline.ts";
import { assertNoSecret, isKeptForSecrets, secretInData, secretInWords } from "../../core/secrets.ts";
import type { CleanupReceipt, ExecResult } from "../provider.ts";
import { execInGuest } from "./guest-exec.ts";
import { Places, USUAL_SIZE, type Size } from "./capacity.ts";
import { assertVouchedFor, diskSeen, machineSeen, pointSeen, type StorageSeen } from "./storage.ts";
import type { Approval } from "./approval.ts";
import { askedOf, assertAsAsked } from "./as-asked.ts";
import { CALL_MS, Calls, outcomeOf, TEARDOWN_MS, toldBy, TookTooLong, type AttemptRecord, type CallRecord } from "./calls.ts";
import { assertCutOff, Fence, NET } from "./cut-off.ts";
import { assertClean, type Held } from "./inside.ts";
import { Journal, OWNER_LABEL, type Entry } from "./journal.ts";
import { assertProven } from "./proven-image.ts";
import { carries, sweep, type Kind, type Labelled } from "./sweep.ts";

export { NET };
export const RUN_LABEL = "forklab-run";
export const EXPIRES_LABEL = "forklab-expires";
/** Every operation inside a machine is done as one user, so files and commands agree on who owns what. */
export const AS_ROOT = { user: "root" } as const;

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
  /** Each attempt of such a call, as soon as it is over. */
  attempt?(record: AttemptRecord): void;
  /** A call that failed or had to be asked again. */
  call?(record: CallRecord): void;
  /** What the cluster says of a disk or a point once it can be used, and of all that is removed. It costs no call of its own. */
  storage?(seen: StorageSeen): void;
}

export interface VirtaxRunOptions {
  readonly client: Client;
  /**
   * `vendor-fake` is the in-memory control plane of `virtax/testing`, for tests. Anything else counts as a real cluster, where
   * nothing is made without a journal in a file.
   */
  readonly cluster: "real" | "vendor-fake";
  /** Unique to this run. Everything made carries it as a label, and cleanup removes only what carries it. */
  readonly runId: string;
  /** Longest wait for one machine, disk or point. The SDK's own waits have no limit. */
  readonly waitMs?: number;
  /** How long a momentary refusal is asked again. */
  readonly retryMs?: number;
  /** Longest wait for the answer to one call that does not itself wait for a machine, disk or point. */
  readonly callMs?: number;
  /** For removing everything at the end, and nothing of it is taken from the time that the run has. */
  readonly teardownMs?: number;
  /** How long the cluster is asked again for something that was asked for and gave no answer, before it is reported as unknown. */
  readonly settleMs?: number;
  /**
   * One for all that has the same label, also where several of these make it one after another. A real cluster takes one in a
   * file, or whatever a killed run leaves could not be told from other people's. Only the vendor's fake does with none.
   */
  readonly journal?: Journal;
  readonly observe?: Observer;
  /** Gives up waiting. Cleanup does not listen to it. */
  readonly signal?: AbortSignal;
  /** When everything has to be over but the removal of things, every single call to the cluster included. */
  readonly until?: Deadline;
  /**
   * What the image stood for when the smoke test passed, or null where the cluster did not say. No machine boots from
   * anything else then. Left out where no proof is spoken of, as by the smoke test, which makes it.
   */
  readonly provenDigest?: string | null;
  /** For every machine that boots. A fork has the size of the machine it was captured from. */
  readonly size?: Size;
  /** The most machines this run has at once. One more waits for another to go, up to `waitMs`. */
  readonly maxMachines?: number;
  /** Says of everything whether it may get into a machine. No run on a real cluster without one. */
  readonly approval?: Approval;
  /** Values that never go into a machine, whatever they look like. */
  readonly secrets?: readonly string[];
  /** When whatever is left of the run is overdue. It is a label for people and for `recover`: the cluster removes nothing by itself. */
  readonly expires?: string;
  /** Only for the vendor's fake, whose machines have no inside unless a test plays it. Any other cluster's machines are always asked. */
  readonly lookInside?: boolean;
}

/**
 * The machines, disks, points and networks of one run on Virtax. The live smoke test and the checkout experiment both go
 * through here, so what the first proves about capture and fork holds for the code the second uses.
 */
export class VirtaxRun {
  readonly labels: Readonly<Record<string, string>>;
  readonly #client: Client;
  readonly #calls: Calls;
  readonly #waitMs: number;
  readonly #teardownMs: number;
  readonly #settleMs: number;
  readonly #runId: string;
  readonly #journal: Journal;
  readonly #observe: Observer;
  readonly #signal: AbortSignal | undefined;
  readonly #provenDigest: string | null | undefined;
  readonly #secrets: readonly string[];
  readonly #size: Size;
  readonly #places: Places;
  #unheard: { readonly error: unknown } | undefined;
  /** What was described for the last time. */
  readonly #toldOf = new Set<string>();
  /** The network of each machine, by the machine's name. */
  readonly #networks = new Map<string, Network>();
  readonly #fence: Fence;
  /** What each machine of this run was asked for with, and how it is called, by its id. */
  readonly #held = new Map<string, Held>();
  /** The same of the machine that each point of this run was captured from, by the point's id. */
  readonly #captured = new Map<string, Held & { readonly of: string }>();
  readonly #inside: boolean;
  readonly #approval: Approval | undefined;

  constructor(options: VirtaxRunOptions) {
    this.#client = options.client;
    this.#runId = options.runId;
    if (options.cluster !== "vendor-fake" && typeof options.journal?.path !== "string") {
      throw new Error("no run on a cluster without a journal in a file: if it were killed, nobody could say what it had made. Nothing was made");
    }
    if (options.cluster !== "vendor-fake" && options.approval === undefined) {
      throw new Error("no run on a cluster without somebody who says what may get into its machines: a snapshot keeps all of it. Nothing was made");
    }
    this.#approval = options.approval;
    this.#journal = options.journal ?? new Journal();
    const { owner } = this.#journal;
    this.labels = { [RUN_LABEL]: options.runId, ...(owner === null ? {} : { [OWNER_LABEL]: owner }), ...(options.expires === undefined ? {} : { [EXPIRES_LABEL]: options.expires }) };
    this.#secrets = options.secrets ?? [];
    this.#size = options.size ?? USUAL_SIZE;
    this.#places = new Places(options.maxMachines ?? Infinity, options.waitMs ?? 120_000);
    this.#waitMs = options.waitMs ?? 120_000;
    this.#teardownMs = options.teardownMs ?? TEARDOWN_MS;
    this.#settleMs = options.settleMs ?? Math.min(10_000, options.retryMs ?? 30_000);
    this.#observe = options.observe ?? {};
    this.#signal = options.until === undefined ? options.signal : AbortSignal.any([...(options.signal === undefined ? [] : [options.signal]), options.until.ended]);
    this.#calls = new Calls({ until: options.until, callMs: options.callMs ?? CALL_MS, retryMs: options.retryMs ?? 30_000, signal: this.#signal, observe: (record) => this.#tell(({ call }) => call?.(record)), attempt: (record) => this.#tell(({ attempt }) => attempt?.(record)) });
    this.#provenDigest = options.provenDigest;
    this.#fence = new Fence(this.#client, this.#calls, this.labels);
    this.#inside = options.cluster !== "vendor-fake" || options.lookInside === true;
  }

  /**
   * Boots a machine from an OCI image, on a network that is its own and with no way out. With `beside` it goes on the network of
   * that machine instead. That is for the smoke test alone, which has to show that two machines on one network do reach each other.
   */
  async boot(name: string, image: string, command: readonly string[], { beside }: { readonly beside?: string } = {}): Promise<OciMachine> {
    const client = this.#client;
    const [program, ...args] = command;
    if (program === undefined) throw new Error(`machine ${name} was given no command`);
    this.assertHarmless(`the command of machine ${name}`, command);
    this.assertHarmless(`the image reference of machine ${name}`, image);
    this.#approval?.name(name);
    this.#approval?.image(image);
    this.#approval?.machine(command);
    const shared = beside === undefined ? undefined : this.#networks.get(beside);
    if (beside !== undefined && shared === undefined) throw new Error(`there is no machine ${beside} to put ${name} beside`);
    await this.#places.take(name, this.#signal);
    // `image.oci(reference)` may answer with a disk made before, by someone else. This one is always the run's own.
    const onDisk = async () => await this.#imageOn(await this.#disk(`${name}-boot`, `${name}.image-disk`, `${name}.disk.fromImage`, (described) => client.disk.fromImage(image, described)), image);
    const [from, network] = await both(onDisk(), shared ?? this.#ownNetwork(name));
    const { cpus, memoryBytes: memory } = this.#size;
    return await this.#looked(name, await this.#start(name, network, this.#size, { asked: askedOf(from, command), names: { host: named(name), startedAs: named(name) } }, (described) => client.machine.create({ ...described, from, cpus, memory, command: [program], args, devices: [this.#net(network)] })));
  }

  /** The last look at what goes into a machine. Whoever starts a run has looked before, and says it in better words. */
  assertHarmless(where: string, content: string | readonly string[]): void {
    assertNoSecret(where, content, this.#secrets);
  }

  /** The same for a file, which its path can give away as well. */
  assertHarmlessFile(path: string, bytes: Uint8Array): void {
    if (isKeptForSecrets(path)) throw new Error(`the file ${path} is one that programs keep secrets in. It was not sent, since everything in a machine is in every snapshot and every fork of it`);
    this.assertHarmless(`the file ${path}`, new TextDecoder().decode(bytes));
    this.#approval?.file(path, bytes);
  }

  /** Makes a disk from an image, for machines to boot copies of. It is given to none itself. */
  async imageDisk(name: string, image: string): Promise<{ readonly disk: Disk; readonly from: OciImage }> {
    this.assertHarmless(`the image reference of disk ${name}`, image);
    this.#approval?.name(name);
    this.#approval?.image(image);
    const disk = await this.#disk(name, `${name}.image-disk`, `${name}.disk.fromImage`, (described) => this.#client.disk.fromImage(image, described));
    return { disk, from: await this.#imageOn(disk, image) };
  }

  /** For what only looks, and is given up as soon as the run is. */
  async read<Result>(stage: string, look: () => Promise<Result>): Promise<Result> {
    return await this.#calls.read(stage, look);
  }

  /** For what else is asked of the cluster and changes nothing when it is asked twice. */
  async ask<Result>(stage: string, ask: () => Promise<Result>): Promise<Result> {
    return await this.#calls.ask(stage, ask);
  }

  /** For what must not be done twice. */
  async once<Result>(stage: string, ask: () => Promise<Result>): Promise<Result> {
    return await this.#calls.once(stage, ask);
  }

  /** Rejects unless the machine is still as it was started, with no way out, nobody beside it and no way in. */
  async assertStillCutOff(machine: Machine): Promise<void> {
    await this.#fence.look(machine, { whole: true });
  }

  /**
   * Captures memory, processors and disks at one instant, and waits until any worker could start from it. The machine is looked at
   * before and after: what came into it over an open network would be in the point, and in every fork of it. So would a variable
   * that it was given since, and the machine is asked for those both times as well.
   */
  async capture(machine: Machine, name: string): Promise<OciPoint> {
    this.#approval?.name(name);
    await this.assertStillCutOff(machine);
    await this.#looked(`${name}.source`, machine);
    const point = await this.#timed(`${name}.capture`, () => this.#make("point", name, `${name}.machine.capture`, (described) => this.#client.machine.capture(machine, described)));
    const ready = await this.#timed(`${name}.ready`, () => this.#calls.wait(`${name}.point.ready`, this.#waitMs, (signal) => this.#client.waitForReady(point, { signal })));
    this.#tell(({ storage }) => storage?.(pointSeen(ready, "ready")));
    if (ready.kind !== "oci") throw new Error(`point ${ready.id} is not of an oci machine`);
    if (ready.of !== machine.id) throw new Error(`point ${ready.id} is not of machine ${machine.id}, which was captured, so nobody can say what is in it`);
    assertVouchedFor(`point ${named(name)} (${ready.id})`, ready);
    await this.assertStillCutOff(machine);
    await this.#looked(`${name}.source-after`, machine);
    this.#captured.set(ready.id, { ...this.#held.get(machine.id)!, of: machine.id });
    return ready;
  }

  /** Starts a machine that carries on from the point, on a copy of the point's frozen boot disk that is its own. */
  async fork(point: OciPoint, name: string): Promise<OciMachine> {
    const client = this.#client;
    this.#approval?.name(name);
    const frozen = point.disks["boot"];
    if (frozen === undefined) throw new Error(`point ${point.id} has no boot disk`);
    assertVouchedFor(`point ${point.name} (${point.id})`, point);
    // All that was in the memory of its source is in it. So a run starts nothing from what another one has captured.
    if (!carries(point, this.labels)) throw new Error(`point ${point.id} does not carry the labels of this run, so no machine is started from it`);
    const from = this.#captured.get(point.id);
    if (from === undefined) throw new Error(`point ${point.id} was not captured here, so nobody can say what its machine was started with, and no machine is started from it`);
    // What was seen when it was captured can be long ago. Whoever has the cluster's key can give a point other labels since, or remove it.
    const now = await this.#calls.read(`${name}.point.get`, () => client.point.get(point));
    assertVouchedFor(`point ${point.name} (${point.id})`, now);
    if (!carries(now, this.labels) || whatIs(now) !== whatIs(point) || now.of !== from.of) throw new Error(`point ${point.id} is not any more what this run captured, so no machine is started from it`);
    await this.#places.take(name, this.#signal);
    // Copied here and not by `image.point`, so that the copy carries the run's label and cleanup can find it.
    const onDisk = async () => {
      const disk = await this.#disk(`${name}-boot`, `${name}.disk-copy`, `${name}.disk.copy`, (described) => client.disk.copy(frozen, described));
      return await this.#calls.wait(`${name}.image.point`, this.#waitMs, (signal) => client.image.point(point, { disk, signal }));
    };
    const [image, network] = await both(onDisk(), this.#ownNetwork(name));
    // Its kernel is given its own name. Its command goes on with that of the machine in which it was started, and has to.
    const held: Held = { ...from, names: { host: named(name), startedAs: from.names.startedAs } };
    return await this.#looked(name, await this.#start(name, network, { cpus: point.shape.cpus, memoryBytes: point.shape.memory }, held, (described) => client.machine.create({ ...described, from: image, devices: [this.#net(network)] })));
  }

  /** Asks a machine for something. Before that it has to be as it was started, and after it too, or its answer does not count. */
  async exec(machine: Machine, command: readonly string[], options: { input?: string; cwd?: string; timeoutMs: number }): Promise<ExecResult> {
    if (machine.kind !== "oci") throw new Error(`machine ${machine.id} is not an oci machine`);
    this.assertHarmless(`a command for machine ${machine.id}`, command);
    this.assertHarmless(`the input of a command for machine ${machine.id}`, options.input ?? "");
    this.#approval?.command(command, options.input ?? "", this.#held.get(machine.id) ?? null);
    await this.#fence.look(machine);
    const ran = await execInGuest(this.#client, machine, command, { ...AS_ROOT, ...options, signal: this.#signal });
    await this.assertStillCutOff(machine);
    return ran;
  }

  /** Removes everything that carries the run's label, and nothing else. Safe to call twice. */
  async cleanup(): Promise<CleanupReceipt> {
    const receipt = await this.#remove(() => true, () => true);
    if (receipt.left.length === 0) this.#places.free();
    return receipt;
  }

  /** Removes what was made for the machine of this name, also when making it failed halfway or gave no answer. */
  async release(name: string): Promise<CleanupReceipt> {
    const made: Partial<Record<Kind, string>> = { machine: named(name), disk: named(`${name}-boot`), network: named(`${name}-net`) };
    this.#networks.delete(name);
    this.#fence.forget(name);
    // The disk that a point froze may have the name of the one it was made from.
    const about = (kind: Kind, name: string | undefined) => made[kind] !== undefined && name === made[kind];
    const receipt = await this.#remove((kind, thing) => about(kind, thing.name) && thing.frozen !== true, ({ kind, name }) => about(kind, name));
    if (receipt.left.length === 0) this.#places.free(name);
    return receipt;
  }

  /**
   * What was asked for without an answer may come late. The cluster is asked again for it for a while, and when it has not come
   * by then, that is said: it is reported as left, since nobody can say that it is not there. Whatever the journal still has open
   * is in the receipt, for whichever reason, and so is a journal that could not be written to the end.
   */
  async #remove(wanted: (kind: Kind, thing: Labelled) => boolean, concerned: (entry: Entry) => boolean): Promise<CleanupReceipt> {
    const calls = this.#calls.forTeardown(this.#teardownMs);
    const seen = (kind: Kind, { id, name }: Labelled) => this.#journal.seen(this.#runId, kind, id, name ?? "");
    const open = () => this.#journal.open(this.#runId).filter(concerned);
    const once = async () => {
      const known = open().flatMap(({ kind, id }) => (id === null ? [] : [{ kind, id }]));
      const receipt = await sweep({ client: this.#client, calls, labels: this.labels, waitMs: this.#waitMs, settleMs: this.#settleMs, seen, known }, (kind, thing) => {
        const mine = wanted(kind, thing);
        if (mine) this.#lastSeen(kind, thing);
        return mine;
      });
      for (const id of [...receipt.removed, ...receipt.gone]) this.#journal.gone(this.#runId, id);
      return receipt;
    };
    const awaited = () => open().filter(({ id }) => id === null);
    let { removed, left } = await once();
    const until = performance.now() + this.#settleMs;
    for (let pause = 250; awaited().length > 0 && performance.now() + pause <= until; pause = Math.min(pause * 2, 2000)) {
      await sleep(pause);
      const again = await once();
      removed = [...removed, ...again.removed];
      left = again.left;
    }
    const told = new Set(left.map(({ id }) => id));
    const unknown = open().flatMap(({ kind, id, name }) =>
      id === null ? [{ id: `${kind} ${name}`, why: `it was asked for without an answer. The cluster has not listed it for ${this.#settleMs} ms, and it may still come` }]
      : told.has(id) ? []
      : [{ id, why: `nothing has shown that this ${kind} is gone` }]);
    const problem = this.#journal.problem();
    const unwritten = problem === null ? [] : [{ id: `the journal of ${this.#runId}`, why: `what became of the things in it could not be written there, so they are still open in it: ${problem}` }];
    return { removed: [...new Set(removed)], left: [...left, ...unknown, ...unwritten] };
  }

  /** What the list that a removal goes by says anyway, once for each thing. */
  #lastSeen(kind: Kind, thing: Labelled): void {
    if (kind === "network" || this.#toldOf.has(thing.id)) return;
    this.#toldOf.add(thing.id);
    this.#tell(({ storage }) => storage?.(kind === "machine" ? machineSeen(thing as Machine) : kind === "point" ? pointSeen(thing as Point, "removal") : diskSeen(thing as Disk, "removal")));
  }

  /** Whoever listens may fail, as on a full disk. That ends the making of things, and never a removal or the wait for one. */
  #tell(what: (observe: Observer) => void): void {
    try {
      what(this.#observe);
    } catch (error) {
      this.#unheard ??= { error };
    }
  }

  /** The one way to make something. It is written down first, and never asked for twice unless the first call surely made nothing. */
  async #make<Thing extends Labelled>(type: Kind, name: string, stage: string, ask: (described: Described) => Promise<Thing>): Promise<Thing> {
    this.#signal?.throwIfAborted();
    if (this.#unheard !== undefined) throw new Error(`what this run does cannot be written down any more, so nothing more is made: ${messageOf(this.#unheard.error)}`);
    const begun = this.#journal.begin({ run: this.#runId, kind: type, name: named(name) });
    const made = (thing: Thing) => {
      begun.made(thing.id);
      this.#tell(({ created }) => created?.({ type, id: thing.id, name: thing.name ?? "" }));
    };
    try {
      const thing = await this.#calls.once(stage, () => ask({ name: named(name), labels: this.labels }), (late) => void late.then(made, () => {}));
      made(thing);
      return thing;
    } catch (error) {
      if (outcomeOf(error) === "unknown") begun.unanswered();
      else begun.refused();
      throw error;
    }
  }

  async #disk(name: string, operation: string, stage: string, ask: (described: Described) => Promise<Disk>): Promise<Disk> {
    return await this.#timed(operation, async () => {
      const disk = await this.#make("disk", name, stage, ask);
      let ready: Disk;
      try {
        ready = await this.#calls.wait(`${name}.disk.ready`, this.#waitMs, (signal) => this.#client.waitForReady(disk, { signal }));
      } catch (error) {
        if (!(error instanceof TookTooLong)) throw error;
        const last = await this.#calls.read(`${name}.disk.get`, () => this.#client.disk.get(disk)).catch(() => undefined);
        throw new Error(`disk ${named(name)} (${disk.id}): it was not ready within ${this.#waitMs} ms; ${reasonOf(last?.waiting)}`);
      }
      this.#tell(({ storage }) => storage?.(diskSeen(ready, "ready")));
      assertVouchedFor(`disk ${named(name)} (${ready.id})`, ready);
      return ready;
    });
  }

  /** What a disk was made from, which has to be what the smoke test passed on. */
  async #imageOn(disk: Disk, image: string): Promise<OciImage> {
    const from = await this.#calls.wait("image.oci", this.#waitMs, (signal) => this.#client.image.oci(disk, { signal }));
    const digest = from.digest ?? null;
    this.#tell(({ image }) => image?.({ reference: from.reference ?? null, digest }));
    if (this.#provenDigest !== undefined) assertProven(image, digest, this.#provenDigest);
    // The cluster says this in the same answer, and no machine has started yet. Nobody here has seen the files of the image.
    const { env, command, args } = from.defaults;
    const why = secretInData(env, this.#secrets) ?? secretInWords([...command, ...args], this.#secrets);
    if (why !== null) throw new Error(`what the image sets for its machines ${why}. No machine was started from it. The cluster has fetched the image, and may keep it`);
    this.#approval?.defaults(image, from.defaults);
    return from;
  }

  async #start(name: string, network: Network, size: Size, held: Held, create: (described: Described) => Promise<OciMachine>): Promise<OciMachine> {
    return await this.#timed(`${name}.start`, async () => {
      const made = await this.#make("machine", name, `${name}.machine.create`, create);
      assertCutOff(made, network, name);
      assertAsAsked(made, held.asked, name);
      const running = await this.#untilRunning(made, name);
      assertCutOff(running, network, name);
      // Before the fence takes the machine as it is for how it should be. From then on every look compares it with this.
      assertAsAsked(running, held.asked, name);
      if (running.name !== held.names.host) throw new Error(`machine ${name} (${running.id}) is not called what this run asked for`);
      if (running.cpus !== size.cpus || running.memory !== size.memoryBytes) {
        throw new Error(`machine ${name} (${running.id}) has ${running.cpus} processors and ${running.memory} bytes of memory, and not ${size.cpus} and ${size.memoryBytes}`);
      }
      this.#held.set(running.id, held);
      this.#fence.keep(name, running, network);
      return running;
    });
  }

  /** Asks the machine itself which variables are in it. The cluster does not tell of all of them. */
  async #looked<Of extends Machine>(name: string, machine: Of): Promise<Of> {
    if (!this.#inside) return machine;
    const held = this.#held.get(machine.id)!;
    const process = await this.#timed(`${name}.environment`, async () => await assertClean(`${name} (${machine.id})`, held, (command, options) => this.exec(machine, command, options)));
    if (process !== null) this.#held.set(machine.id, { ...held, process });
    return machine;
  }

  /** Follows the machine and not only its phase, so that a failure says what the cluster says. */
  async #untilRunning(machine: OciMachine, name: string): Promise<OciMachine> {
    let why: string | undefined;
    try {
      const running = await this.#calls.wait(`${name}.machine.running`, this.#waitMs, async (signal) => {
        for await (const now of this.#client.machine.watch(machine, { signal })) {
          if (now.waiting !== undefined && now.waiting !== why) {
            const why = toldBy(now.waiting);
            this.#tell(({ waiting }) => waiting?.(now.id, why));
          }
          why = now.waiting ?? why;
          if (now.phase === "running" && now.kind === "oci") return now;
          if (now.calledOff !== undefined) throw new Error(`machine ${name} (${now.id}) was called off: ${toldBy(now.calledOff.why)}`);
          if (now.phase === "stopped" && now.wanted === "stopped") {
            const ended = now.kind === "oci" && now.ended !== undefined ? ` (${JSON.stringify(now.ended)})` : "";
            throw new Error(`machine ${name} (${now.id}) stopped by itself${ended}`);
          }
        }
        return undefined;
      });
      if (running !== undefined) return running;
    } catch (error) {
      if (!(error instanceof TookTooLong)) throw error;
    }
    this.#signal?.throwIfAborted();
    // Its reason can change without an event, so it is read once more.
    const last = await this.#calls.read(`${name}.machine.get`, () => this.#client.machine.get(machine)).catch(() => undefined);
    throw new Error(`machine ${name} (${machine.id}) did not run within ${this.#waitMs} ms; ${reasonOf(last?.waiting ?? why)}`);
  }

  async #timed<Result>(operation: string, work: () => Promise<Result>): Promise<Result> {
    this.#signal?.throwIfAborted();
    const started = performance.now();
    const result = await work();
    const ms = Math.round((performance.now() - started) * 10) / 10;
    this.#tell(({ timed }) => timed?.({ operation, ms }));
    return result;
  }

  /**
   * Machines on one network reach each other whatever their egress rules say, and nothing on another network reaches them. So a
   * fork that shared one with its source could change it, or another fork, over the network.
   */
  async #ownNetwork(name: string): Promise<Network> {
    const network = await this.#timed(`${name}.network`, () => this.#make("network", `${name}-net`, `${name}.network.create`, (described) => this.#client.network.create(described)));
    this.#networks.set(name, network);
    return network;
  }

  /** Nothing goes out. A fork does not take this over from its point, so every machine has to be given it again. */
  #net(network: Network) {
    return this.#client.machine.device.net({ name: NET, network, egress: false });
  }
}

/** Waits for both before it says that one of them failed. Or something would still be made while it is cleaned up. */
async function both<First, Second>(first: First | Promise<First>, second: Second | Promise<Second>): Promise<[First, Second]> {
  const [one, other] = await Promise.allSettled([first, second]);
  if (one.status === "rejected") throw one.reason;
  if (other.status === "rejected") throw other.reason;
  return [one.value, other.value];
}

/** All that a machine from a point goes by. How far the cluster has got with pinning it is none of that. */
const whatIs = ({ id, kind, of, name, ready, shape, disks }: Point): string =>
  JSON.stringify([id, kind, of, name, ready, shape.cpus, String(shape.memory), Object.entries(disks).sort(([one], [other]) => (one < other ? -1 : 1))]);

interface Described {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
}

const named = (name: string): string => `forklab-${name}`;
const reasonOf = (waiting: string | undefined): string => (waiting === undefined ? "the cluster gives no reason" : `the cluster says: ${toldBy(waiting)}`);

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
