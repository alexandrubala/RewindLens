import { posix } from "node:path";
import type { Client, OciMachine, OciPoint } from "virtax";
import { sha256 } from "../../core/canonical.ts";
import { fileEntry, manifestOf, type FileSet, type Manifest, type ManifestEntry } from "../../core/manifest.ts";
import { assertRelativePath } from "../../core/paths.ts";
import type { CleanupReceipt, ExecRequest, ExecResult, ForkProvider, Machine, Point, ProviderInfo } from "../provider.ts";
import { AS_ROOT, VirtaxRun, type VirtaxRunOptions } from "./virtax-run.ts";

const WORKSPACE = "/forklab";

export interface VirtaxProviderOptions extends VirtaxRunOptions {
  /** `vendor-fake` is the in-memory control plane of `virtax/testing`. It is never reported as live. */
  readonly cluster: "real" | "vendor-fake";
  /** An OCI image with Node 22 in it, by its digest unless the cluster names one for a tag. */
  readonly image: string;
  /** True only after the live smoke test has been checked for this cluster. A configured client is no such proof. */
  readonly memoryProven?: boolean;
}

/**
 * Virtax, through the calls its TypeScript SDK documents (virtax 0.1.21) and no others.
 *
 * The earlier experiment's specific provider path is not yet tried live. The shared capture/fork path passed the smoke test
 * on a real cluster; the causal diagnosis path also ran checkout and inventory. The vendor fake has no machines.
 * Still open:
 *
 * TODO(live): how `exec` reports a command its own `timeout` ended. See `VirtaxRun.exec` for what is assumed.
 */
export class VirtaxProvider implements ForkProvider {
  readonly info: ProviderInfo;
  readonly #client: Client;
  readonly #image: string;
  readonly #run: VirtaxRun;
  readonly #machines = new Map<string, OciMachine>();
  readonly #points = new Map<string, OciPoint>();

  constructor(options: VirtaxProviderOptions) {
    const real = options.cluster === "real";
    if (options.memoryProven === true && options.provenDigest === undefined) throw new Error("a proof of memory holds for the image it was made with, and none is named");
    this.info = {
      kind: "virtax",
      label: real ? "Virtax cluster" : "NOT LIVE: Virtax SDK on the vendor's fake control plane, no microVMs",
      live: real,
      capturesMemory: real && options.memoryProven === true,
    };
    this.#client = options.client;
    this.#image = options.image;
    this.#run = new VirtaxRun(options);
  }

  async provision(name: string, files: FileSet): Promise<Machine> {
    const machine = this.#known(await this.#run.boot(name, this.#image, ["sleep", "infinity"]), name);
    await this.#run.once("fs.mkdir", () => this.#client.machine.fs.mkdir(this.#machine(machine), WORKSPACE, AS_ROOT));
    await this.write(machine, files);
    return machine;
  }

  async capture(machine: Machine, name: string): Promise<Point> {
    const point = await this.#run.capture(this.#machine(machine), name);
    this.#points.set(point.id, point);
    return { id: point.id, name, of: machine.id };
  }

  async fork(point: Point, name: string): Promise<Machine> {
    const from = this.#points.get(point.id);
    if (from === undefined) throw new Error(`no such point: ${point.id}`);
    return this.#known(await this.#run.fork(from, name), name);
  }

  async write(machine: Machine, files: FileSet): Promise<void> {
    const { fs } = this.#client.machine;
    const target = this.#machine(machine);
    for (const [path, bytes] of files) {
      assertRelativePath(path);
      this.#run.assertHarmless(`the file ${path}`, new TextDecoder().decode(bytes));
    }
    for (const [path, bytes] of files) {
      const segments = path.split("/").slice(0, -1);
      for (let depth = 1; depth <= segments.length; depth++) {
        const directory = posix.join(WORKSPACE, ...segments.slice(0, depth));
        const there = await this.#run.ask("fs.exists", () => fs.exists(target, directory, AS_ROOT));
        if (!there) await this.#run.once("fs.mkdir", () => fs.mkdir(target, directory, AS_ROOT));
      }
      await this.#run.ask("fs.write", () => fs.write(target, posix.join(WORKSPACE, path), bytes, AS_ROOT));
    }
  }

  async exec(machine: Machine, request: ExecRequest): Promise<ExecResult> {
    return await this.#run.exec(this.#machine(machine), request.command, {
      cwd: WORKSPACE,
      timeoutMs: request.timeoutMs,
      ...(request.input === undefined ? {} : { input: request.input }),
    });
  }

  async evidence(machine: Machine): Promise<Manifest> {
    const { fs } = this.#client.machine;
    const target = this.#machine(machine);
    const entries: ManifestEntry[] = [];
    const walk = async (directory: string): Promise<void> => {
      for (const entry of await this.#run.ask("fs.list", () => fs.list(target, directory, AS_ROOT))) {
        const absolute = posix.join(directory, entry.name);
        const path = posix.relative(WORKSPACE, absolute);
        if (entry.type === "directory") await walk(absolute);
        else if (entry.type === "file") entries.push(fileEntry(path, await this.#run.ask("fs.read", () => fs.read(target, absolute, AS_ROOT))));
        else if (entry.type === "symlink") {
          const link = entry.symlink ?? "";
          entries.push({ path, type: "symlink", size: Buffer.byteLength(link), sha256: sha256(link) });
        } else throw new Error(`${path} is neither a file, a directory nor a symlink`);
      }
    };
    await walk(WORKSPACE);
    return manifestOf(entries);
  }

  async cleanup(): Promise<CleanupReceipt> {
    return await this.#run.cleanup();
  }

  #known(machine: OciMachine, name: string): Machine {
    this.#machines.set(machine.id, machine);
    return { id: machine.id, name };
  }

  #machine(machine: Machine): OciMachine {
    const known = this.#machines.get(machine.id);
    if (known === undefined) throw new Error(`no such machine: ${machine.id}`);
    return known;
  }
}
