import { randomUUID } from "node:crypto";
import { problemOf } from "../provider.ts";
import type { DiskContents } from "../../benchmark/prepared.ts";
import type { VirtaxRun } from "./virtax-run.ts";

/** Written anew by whatever boots, or there only while it runs. Two machines from the same disk need not agree on them. */
export const NOT_READ = ["/dev", "/proc", "/sys", "/run", "/tmp", "/var", "/forklab", "/etc/hostname", "/etc/hosts", "/etc/resolv.conf", "/etc/mtab"] as const;

/** A machine that does nothing but be there. */
export const IDLE = ["node", "-e", "setInterval(() => {}, 2 ** 30)"] as const;

/**
 * Goes through every file on the disk that `root` is on, in the order of their names' bytes, and works out one digest for each entry of
 * the root: of names, kinds, rights, owners, where links lead, and all that is in the files. No times, since a boot may touch them.
 */
export const READER = `
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const [nonce, root, ...leftOut] = process.argv.slice(1);
const slash = Buffer.from("/");
const device = fs.lstatSync(root).dev;
const buffer = Buffer.allocUnsafe(1 << 20);
const parts = {};
let files = 0, bytes = 0;
const kindOf = (seen) => seen.isFile() ? "file" : seen.isDirectory() ? "directory" : seen.isSymbolicLink() ? "link" : "other";
function look(path, inside, hash) {
  if (leftOut.includes(inside.toString())) return;
  const seen = fs.lstatSync(path);
  if (seen.dev !== device) return;
  const kind = kindOf(seen);
  hash.update(JSON.stringify([inside.toString("hex"), kind, seen.mode, seen.uid, seen.gid, kind === "file" ? seen.size : 0]) + "\\n");
  if (kind === "link") hash.update(fs.readlinkSync(path, { encoding: "buffer" }));
  if (kind === "file") {
    files++;
    const file = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      for (let read; (read = fs.readSync(file, buffer)) > 0; bytes += read) hash.update(buffer.subarray(0, read));
    } finally {
      fs.closeSync(file);
    }
  }
  if (kind === "directory") each(path, inside, (path, inside) => look(path, inside, hash));
}
function each(path, inside, work) {
  const separator = path[path.length - 1] === 47 ? Buffer.alloc(0) : slash;
  for (const name of fs.readdirSync(path, { encoding: "buffer" }).sort(Buffer.compare)) work(Buffer.concat([path, separator, name]), Buffer.concat([inside, slash, name]));
}
each(Buffer.from(root), Buffer.alloc(0), (path, inside) => {
  if (leftOut.includes(inside.toString())) return;
  const hash = createHash("sha256");
  look(path, inside, hash);
  parts[inside.toString()] = hash.digest("hex");
});
console.log("FORKLAB-CONTENTS " + nonce + " " + JSON.stringify({ files, bytes, parts }));
`;

/**
 * What a disk holds, as a machine reads it that boots a copy of it. The machine is of the run given here and gone when this returns.
 * It is the disk's own Node that does the reading. So this finds a change that came about, and not one by somebody who changed that too.
 */
export async function contentsBy(run: VirtaxRun, image: string, name: string, timeoutMs: number): Promise<DiskContents> {
  const began = performance.now();
  try {
    const machine = await run.boot(name, image, IDLE);
    const nonce = randomUUID();
    const ran = await run.exec(machine, ["node", "-e", READER, "--", nonce, "/", ...NOT_READ], { timeoutMs });
    const problem = problemOf(ran, timeoutMs);
    if (problem !== null) throw new Error(`reading what ${name} booted from ${problem}`);
    return { ...readAnswer(ran.stdout, nonce), ms: Math.round((performance.now() - began) * 10) / 10 };
  } finally {
    const { left } = await run.release(name);
    if (left.length > 0) throw new Error(`the machine that read the disk could not be removed: ${left[0]!.why}`);
  }
}

function readAnswer(stdout: string, nonce: string): Omit<DiskContents, "ms"> {
  const prefix = `FORKLAB-CONTENTS ${nonce} `;
  const lines = stdout.split("\n").filter((line) => line.startsWith(prefix));
  let found: Partial<DiskContents> | null = null;
  try {
    found = JSON.parse(lines.length === 1 ? lines[0]!.slice(prefix.length) : "null") as Partial<DiskContents> | null;
  } catch {}
  const { files, bytes, parts } = found ?? {};
  const isWhole = Number.isSafeInteger(files) && files! > 0 && Number.isSafeInteger(bytes) && typeof parts === "object" && parts !== null && Object.values(parts).every((digest) => /^[0-9a-f]{64}$/.test(digest));
  if (!isWhole) throw new Error("the machine that read the disk gave no answer that can be used");
  return { files: files!, bytes: bytes!, parts: parts! };
}
