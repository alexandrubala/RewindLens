import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { Client, OciMachine } from "virtax";
import { sha256 } from "../../core/canonical.ts";
import { manifestOf, type Manifest, type ManifestEntry } from "../../core/manifest.ts";
import { atMost } from "./transport.ts";
import type { VirtaxRun } from "./virtax-run.ts";

/** What a workspace may be at most. Those of this repository have about ten files of a few KiB. */
export interface TreeLimits {
  /** Directories inside one another. */
  readonly depth: number;
  /** Files, directories and links together. */
  readonly entries: number;
  readonly fileBytes: number;
  readonly totalBytes: number;
  readonly ms: number;
}
export const TREE_LIMITS: TreeLimits = { depth: 32, entries: 10_000, fileBytes: 16 * 1024 * 1024, totalBytes: 64 * 1024 * 1024, ms: 120_000 };

/**
 * Every file below a directory of a machine, by its digest. What runs in the machine decides how much there is, so each limit is
 * looked at before more is asked for, no file is kept in memory, and beyond a limit there is no manifest at all: a part of the
 * evidence is none.
 */
export async function manifestIn(client: Client, run: Pick<VirtaxRun, "read">, machine: OciMachine, root: string, user: { readonly user: string }, limits: TreeLimits = TREE_LIMITS): Promise<Manifest> {
  const { fs } = client.machine;
  const until = performance.now() + limits.ms;
  const entries: ManifestEntry[] = [];
  let [seen, total] = [0, 0];
  const refuse = (why: string): never => {
    throw new Error(`the files of machine ${machine.id} are not read: ${why}`);
  };
  const inTime = () => performance.now() < until || refuse(`it took longer than ${limits.ms} ms`);

  const digestOfFile = async (path: string, absolute: string, expected: number): Promise<ManifestEntry> => {
    const room = Math.min(limits.fileBytes, limits.totalBytes - total);
    const tooBig = () => refuse(`${path} has more than the ${room} bytes that may still be read`);
    if (expected > room) tooBig();
    const read = await run.read("fs.read", async () => {
      const hash = createHash("sha256");
      let size = 0;
      // One byte more than there is room for, so that a file that grew meanwhile is noticed.
      for await (const chunk of fs.readStream(machine, absolute, { ...user, length: room + 1 })) {
        size += chunk.byteLength;
        if (size > room) return null;
        hash.update(chunk);
      }
      return { size, sha256: hash.digest("hex") };
    });
    if (read === null) return tooBig();
    total += read.size;
    return { path, type: "file", ...read };
  };

  const walk = async (directory: string, depth: number): Promise<void> => {
    inTime();
    if (depth > limits.depth) refuse(`directories are more than ${limits.depth} deep`);
    const room = limits.entries - seen;
    // The SDK keeps a whole list in memory before it gives it out, so the limit is held where the messages come in.
    const found = await run.read("fs.list", () => atMost(room, () => fs.list(machine, directory, user)));
    if (found === null) return refuse(`there are more than ${limits.entries} of them`);
    seen += found.length;
    for (const entry of found) {
      inTime();
      const { name } = entry;
      if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0") || !Buffer.from(name).equals(entry.nameBytes)) refuse(`one has the name ${JSON.stringify(name)}`);
      const absolute = posix.join(directory, name);
      const path = posix.relative(root, absolute);
      if (entry.type === "directory") await walk(absolute, depth + 1);
      else if (entry.type === "file") entries.push(await digestOfFile(path, absolute, entry.size));
      else if (entry.type === "symlink") {
        const link = entry.symlink ?? "";
        entries.push({ path, type: "symlink", size: Buffer.byteLength(link), sha256: sha256(link) });
      } else refuse(`${path} is neither a file, a directory nor a symlink`);
    }
  };
  await walk(root, 1);
  return manifestOf(entries);
}
