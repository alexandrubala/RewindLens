import { posix } from "node:path";
import type { Arrival, Client, Machine as VirtaxMachine, Network, OciMachine, OciPoint } from "virtax";
import { sha256 } from "../../core/canonical.ts";
import { fileEntry, manifestOf, type FileSet, type Manifest, type ManifestEntry } from "../../core/manifest.ts";
import { assertRelativePath } from "../../core/paths.ts";
import type { CleanupReceipt, ExecRequest, ExecResult, ForkProvider, Machine, Point, ProviderInfo } from "../provider.ts";

const WORKSPACE = "/forklab";
const NET = "eth0";
const RUN_LABEL = "forklab-run";
/** Every operation inside a machine is done as one user, so files and commands agree on who owns what. */
const AS_ROOT = { user: "root" } as const;

export interface VirtaxProviderOptions {
  readonly client: Client;
  /** `vendor-fake` is the in-memory control plane of `virtax/testing`. It is never reported as live. */
  readonly cluster: "real" | "vendor-fake";
  /** An OCI image with Node 22 in it, such as `docker.io/library/node:22-alpine`. */
  readonly image: string;
  /** Unique to this run. Everything made carries it as a label, and cleanup removes only what carries it. */
  readonly runId: string;
  /** Longest wait for one machine, disk or point. The SDK's own waits have no limit. */
  readonly waitMs?: number;
}

/**
 * Virtax, through the calls its TypeScript SDK documents (virtax 0.1.21) and no others.
 *
 * NOT YET RUN AGAINST A CLUSTER. It compiles against the published types and passes its tests on the vendor's fake
 * control plane, which has no machines behind it. What only a cluster can settle, for milestone 2:
 *
 * TODO(live): how `exec` reports a command its own `timeout` ended. The SDK answers 128 for any signal, so 128 at or
 *             after the limit is taken for a timeout.
 * TODO(live): that `node` in the image is on root's PATH for `exec`.
 * TODO(live): that `egress: false` on every fork holds from the first instant, tried from inside a fork.
 * TODO(live): that a program running at capture carries on in each fork. The checkout fixture keeps its state in
 *             files, so passing it says nothing about memory.
 * TODO(live): retrying a capture that is refused for a moment (`conflict`), as the points guide describes.
 */
export class VirtaxProvider implements ForkProvider {
  readonly info: ProviderInfo;
  readonly #client: Client;
  readonly #image: string;
  readonly #runId: string;
  readonly #labels: Readonly<Record<string, string>>;
  readonly #waitMs: number;
  readonly #machines = new Map<string, OciMachine>();
  readonly #points = new Map<string, OciPoint>();
  #network: Network | undefined;

  constructor(options: VirtaxProviderOptions) {
    const real = options.cluster === "real";
    this.info = {
      kind: "virtax",
      label: real ? "Virtax cluster" : "NOT LIVE: Virtax SDK on the vendor's fake control plane, no microVMs",
      live: real,
      capturesMemory: real,
    };
    this.#client = options.client;
    this.#image = options.image;
    this.#runId = options.runId;
    this.#labels = { [RUN_LABEL]: options.runId };
    this.#waitMs = options.waitMs ?? 120_000;
  }

  async provision(name: string, files: FileSet): Promise<Machine> {
    const client = this.#client;
    this.#network ??= await client.network.create(this.#named("net"));
    // `image.oci(reference)` may answer with a disk made before, by someone else. This one is always the run's own.
    const disk = await client.disk.fromImage(this.#image, this.#named(`${name}-boot`), this.#waiting());
    const arrival = await client.machine.create(
      {
        ...this.#named(name),
        from: await client.image.oci(disk, { signal: this.#deadline() }),
        command: ["sleep"],
        args: ["infinity"],
        devices: [this.#net()],
      },
      this.#waiting(),
    );
    const machine = this.#arrived(arrival, name);
    await client.machine.fs.mkdir(this.#machine(machine), WORKSPACE, AS_ROOT);
    await this.write(machine, files);
    return machine;
  }

  async capture(machine: Machine, name: string): Promise<Point> {
    const point = await this.#client.machine.capture(this.#machine(machine), this.#named(name), this.#waiting());
    this.#points.set(point.id, point);
    return { id: point.id, name, of: machine.id };
  }

  async fork(point: Point, name: string): Promise<Machine> {
    const client = this.#client;
    const from = this.#points.get(point.id);
    if (from === undefined) throw new Error(`no such point: ${point.id}`);
    const frozen = from.disks["boot"];
    if (frozen === undefined) throw new Error(`point ${point.id} has no boot disk`);
    // Copied here and not by `image.point`, so that the copy carries the run's label and cleanup can find it.
    const disk = await client.disk.copy(frozen, this.#named(`${name}-boot`), this.#waiting());
    const arrival = await client.machine.create(
      { ...this.#named(name), from: await client.image.point(from, { disk, signal: this.#deadline() }), devices: [this.#net()] },
      this.#waiting(),
    );
    return this.#arrived(arrival, name);
  }

  async write(machine: Machine, files: FileSet): Promise<void> {
    const { fs } = this.#client.machine;
    const target = this.#machine(machine);
    for (const path of files.keys()) assertRelativePath(path);
    for (const [path, bytes] of files) {
      const segments = path.split("/").slice(0, -1);
      for (let depth = 1; depth <= segments.length; depth++) {
        const directory = posix.join(WORKSPACE, ...segments.slice(0, depth));
        if (!(await fs.exists(target, directory, AS_ROOT))) await fs.mkdir(target, directory, AS_ROOT);
      }
      await fs.write(target, posix.join(WORKSPACE, path), bytes, AS_ROOT);
    }
  }

  async exec(machine: Machine, request: ExecRequest): Promise<ExecResult> {
    const started = performance.now();
    const ran = await this.#client.machine.exec(this.#machine(machine), request.command, {
      ...AS_ROOT,
      cwd: WORKSPACE,
      input: request.input ?? "",
      timeout: Math.ceil(request.timeoutMs / 1000),
      // The machine ends the command itself. This only frees the caller should the connection hang.
      signal: AbortSignal.timeout(request.timeoutMs + 10_000),
    });
    const decoder = new TextDecoder();
    return {
      code: ran.code,
      stdout: decoder.decode(ran.output),
      stderr: decoder.decode(ran.errors),
      timedOut: ran.code === 128 && performance.now() - started >= request.timeoutMs,
    };
  }

  async evidence(machine: Machine): Promise<Manifest> {
    const { fs } = this.#client.machine;
    const target = this.#machine(machine);
    const entries: ManifestEntry[] = [];
    const walk = async (directory: string): Promise<void> => {
      for (const entry of await fs.list(target, directory, AS_ROOT)) {
        const absolute = posix.join(directory, entry.name);
        const path = posix.relative(WORKSPACE, absolute);
        if (entry.type === "directory") await walk(absolute);
        else if (entry.type === "file") entries.push(fileEntry(path, await fs.read(target, absolute, AS_ROOT)));
        else if (entry.type === "symlink") {
          const link = entry.symlink ?? "";
          entries.push({ path, type: "symlink", size: Buffer.byteLength(link), sha256: sha256(link) });
        } else throw new Error(`${path} is neither a file, a directory nor a symlink`);
      }
    };
    await walk(WORKSPACE);
    return manifestOf(entries);
  }

  /**
   * Finds what to remove by the run's label and not by what this object remembers, so a machine whose creation ended in
   * `outcome-unknown` is found too. The label is checked again on each thing before it is removed.
   */
  async cleanup(): Promise<CleanupReceipt> {
    const client = this.#client;
    const removed: string[] = [];
    const left: { id: string; why: string }[] = [];
    const sweep = async <Thing extends { id: string; labels?: Readonly<Record<string, string>> | undefined }>(
      kind: string,
      list: () => Promise<Thing[]>,
      remove: (thing: Thing) => Promise<unknown>,
    ) => {
      let found: Thing[];
      try {
        found = await list();
      } catch (error) {
        left.push({ id: `any ${kind} labelled ${RUN_LABEL}=${this.#runId}`, why: messageOf(error) });
        return;
      }
      for (const thing of found.filter((each) => each.labels?.[RUN_LABEL] === this.#runId)) {
        try {
          await remove(thing);
          removed.push(thing.id);
        } catch (error) {
          left.push({ id: thing.id, why: messageOf(error) });
        }
      }
    };
    const labels = this.#labels;
    await sweep("machine", () => client.machine.list({ labels }), async (machine: VirtaxMachine) => {
      if (machine.phase !== "stopped") await client.machine.stop(machine, { force: true, ...this.#waiting() });
      await client.machine.remove(machine);
    });
    await sweep("point", () => client.point.list({ labels }), (point) => client.point.remove(point));
    // A point's own frozen disks go with it, so only the run's boot disks are left by now.
    await sweep("disk", () => client.disk.list({ labels, frozen: false }), (disk) => client.disk.remove(disk));
    await sweep("network", () => client.network.list({ labels }), (network) => client.network.remove(network));
    return { removed, left };
  }

  #named(name: string): { name: string; labels: Readonly<Record<string, string>> } {
    return { name: `forklab-${name}`, labels: this.#labels };
  }

  /** Nothing goes out. A fork does not take this over from its point, so every machine has to be given it again. */
  #net() {
    if (this.#network === undefined) throw new Error("nothing has been provisioned yet");
    return this.#client.machine.device.net({ name: NET, network: this.#network, egress: false });
  }

  #deadline(): AbortSignal {
    return AbortSignal.timeout(this.#waitMs);
  }

  #waiting(): { wait: true; signal: AbortSignal } {
    return { wait: true, signal: this.#deadline() };
  }

  #arrived(arrival: Arrival, name: string): Machine {
    if ("calledOff" in arrival) throw new Error(`machine ${name} was called off: ${arrival.why}`);
    if ("overtaken" in arrival) throw new Error(`machine ${name} was changed by someone else while it started`);
    const machine = arrival.arrived;
    if (machine.kind !== "oci") throw new Error(`machine ${name} is not an oci machine`);
    this.#machines.set(machine.id, machine);
    return { id: machine.id, name };
  }

  #machine(machine: Machine): OciMachine {
    const known = this.#machines.get(machine.id);
    if (known === undefined) throw new Error(`no such machine: ${machine.id}`);
    return known;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
