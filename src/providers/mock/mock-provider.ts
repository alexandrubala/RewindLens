import { spawn } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sha256 } from "../../core/canonical.ts";
import { fileEntry, manifestOf, type FileSet, type Manifest, type ManifestEntry } from "../../core/manifest.ts";
import { assertRelativePath } from "../../core/paths.ts";
import type { CleanupReceipt, ExecRequest, ExecResult, ForkProvider, Machine, Point, ProviderInfo } from "../provider.ts";

const MAX_OUTPUT_BYTES = 1024 * 1024;
/** Several branches run at once, and Node would let each grow to gigabytes. */
const MAX_HEAP_MB = 256;

/**
 * MOCK. No virtual machine, no Virtax, no memory snapshot: a "machine" is a directory, a "point" is a copy of one, and
 * a "fork" is a copy of that copy. Commands do run for real, as Node processes that Node's permission model keeps
 * inside their own directory. That stops accidents between branches; it is not a boundary for hostile code.
 */
export class MockProvider implements ForkProvider {
  readonly info: ProviderInfo = {
    kind: "mock",
    label: "MOCK: local directories, no Virtax and no microVMs",
    live: false,
    capturesMemory: false,
  };

  readonly #root: string;
  readonly #directories = new Map<string, string>();
  #closed = false;

  private constructor(root: string) {
    this.#root = root;
  }

  /** `base` is created when missing. Each provider works in a new directory of its own below it. */
  static async create(base: string): Promise<MockProvider> {
    await mkdir(base, { recursive: true });
    return new MockProvider(await realpath(await mkdtemp(join(base, "mock-"))));
  }

  async provision(name: string, files: FileSet): Promise<Machine> {
    const { id, directory } = this.#reserve("machine", name);
    await mkdir(directory);
    const machine = { id, name };
    await this.write(machine, files);
    return machine;
  }

  async capture(machine: Machine, name: string): Promise<Point> {
    const from = this.#directoryOf(machine.id);
    const { id, directory } = this.#reserve("point", name);
    await copyTree(from, directory);
    return { id, name, of: machine.id };
  }

  async fork(point: Point, name: string): Promise<Machine> {
    const from = this.#directoryOf(point.id);
    const { id, directory } = this.#reserve("machine", name);
    await copyTree(from, directory);
    return { id, name };
  }

  async write(machine: Machine, files: FileSet): Promise<void> {
    const directory = this.#directoryOf(machine.id);
    for (const path of files.keys()) assertRelativePath(path);
    for (const [path, bytes] of files) {
      const target = join(directory, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes);
    }
  }

  async exec(machine: Machine, request: ExecRequest): Promise<ExecResult> {
    const directory = this.#directoryOf(machine.id);
    const [program, ...args] = request.command;
    if (program !== "node") throw new Error(`the mock provider only runs "node", not ${JSON.stringify(program)}`);
    return await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [`--max-old-space-size=${MAX_HEAP_MB}`, "--permission", `--allow-fs-read=${directory}`, `--allow-fs-write=${directory}`, ...args],
        // The environment is written out in full, so nothing of the caller's, such as a key, reaches a candidate.
        { cwd: directory, env: { TZ: "UTC", LANG: "C" }, stdio: ["pipe", "pipe", "pipe"] },
      );
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let size = 0;
      let timedOut = false;
      let tooLong = false;
      const collect = (into: Buffer[]) => (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size <= MAX_OUTPUT_BYTES) into.push(chunk);
        else {
          tooLong = true;
          child.kill("SIGKILL");
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, request.timeoutMs);
      child.stdout.on("data", collect(stdout));
      child.stderr.on("data", collect(stderr));
      // A command may end without reading its input; the broken pipe says nothing its exit code does not.
      child.stdin.on("error", () => {});
      child.stdin.end(request.input ?? "");
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const errors = Buffer.concat(stderr).toString("utf8");
        resolve({
          code,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: tooLong ? `${errors}\n[ended: wrote more than ${MAX_OUTPUT_BYTES} bytes]` : errors,
          timedOut,
        });
      });
    });
  }

  async evidence(machine: Machine): Promise<Manifest> {
    const entries: ManifestEntry[] = [];
    const walk = async (directory: string, prefix: string): Promise<void> => {
      for (const name of await readdir(directory)) {
        const absolute = join(directory, name);
        const path = `${prefix}${name}`;
        const stats = await lstat(absolute);
        if (stats.isDirectory()) await walk(absolute, `${path}/`);
        else if (stats.isFile()) entries.push(fileEntry(path, await readFile(absolute)));
        else if (stats.isSymbolicLink()) {
          const target = await readlink(absolute);
          entries.push({ path, type: "symlink", size: Buffer.byteLength(target), sha256: sha256(target) });
        } else throw new Error(`${path} is neither a file, a directory nor a symlink`);
      }
    };
    await walk(this.#directoryOf(machine.id), "");
    return manifestOf(entries);
  }

  async release(name: string): Promise<CleanupReceipt> {
    const id = `mock-machine-${name}`;
    const directory = this.#directories.get(id);
    if (directory === undefined) return { removed: [], left: [] };
    try {
      await removeTree(directory);
    } catch (error) {
      return { removed: [], left: [{ id, why: String(error) }] };
    }
    this.#directories.delete(id);
    return { removed: [id], left: [] };
  }

  async cleanup(): Promise<CleanupReceipt> {
    if (this.#closed) return { removed: [], left: [] };
    const ids = [...this.#directories.keys()];
    try {
      await removeTree(this.#root);
    } catch (error) {
      return { removed: [], left: ids.map((id) => ({ id, why: String(error) })) };
    }
    this.#closed = true;
    this.#directories.clear();
    return { removed: ids, left: [] };
  }

  /** Names are taken before any await, so two calls at once cannot share a directory. */
  #reserve(kind: "machine" | "point", name: string): { id: string; directory: string } {
    if (this.#closed) throw new Error("the mock provider has been cleaned up");
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`bad ${kind} name ${JSON.stringify(name)}`);
    const id = `mock-${kind}-${name}`;
    if (this.#directories.has(id)) throw new Error(`${id} already exists`);
    const directory = join(this.#root, id);
    this.#directories.set(id, directory);
    return { id, directory };
  }

  #directoryOf(id: string): string {
    const directory = this.#directories.get(id);
    if (directory === undefined) throw new Error(`no such machine or point: ${id}`);
    return directory;
  }
}

/** On macOS `rm` has been seen to report success and leave an empty directory. So the disk is asked, not the call. */
async function removeTree(directory: string): Promise<void> {
  for (let attempt = 0; attempt < 3 && existsSync(directory); attempt++) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  if (existsSync(directory)) throw new Error("it is still there after its removal");
}

/** Uses the file system's own copy-on-write where it has one (APFS, btrfs), and a plain copy elsewhere. */
async function copyTree(from: string, to: string): Promise<void> {
  await cp(from, to, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
}
