import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { assertRelativePath } from "./paths.ts";
import { UsageError } from "./usage-error.ts";
import { isRawLog } from "../experiment/raw-log.ts";

const KIB = 1024;
/** How much of each kind of file is read at most. Asked before anything is read, and again while reading. */
export const MOST_BYTES = {
  configuration: 256 * KIB,
  /** Linux takes no single argument of 128 KiB or more, and a whole application is one. */
  application: 120 * KIB,
  trace: 1024 * KIB,
  candidate: 1024 * KIB,
  /** A long benchmark is a few MiB. */
  report: 64 * 1024 * KIB,
} as const;
const DEEPEST_JSON = 64;

const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;

/** All of an open file, and never more than `most` bytes, also when it grows meanwhile. */
function readOpen(file: number, most: number): Buffer {
  const found = fstatSync(file);
  if (!found.isFile()) throw new Error("it is no regular file");
  if (found.size > most) throw new Error(`it has ${found.size} bytes, and at most ${most} are read`);
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * KIB, most + 1 - size));
    const read = readSync(file, chunk);
    if (read === 0) return Buffer.concat(chunks, size);
    chunks.push(chunk.subarray(0, read));
    size += read;
    if (size > most) throw new Error(`it grew while it was read, and at most ${most} bytes are read`);
  }
}

function using<Result>(path: string, flags: number, work: (file: number) => Result): Result {
  // Without O_NONBLOCK, opening a pipe that nobody writes to would wait for ever.
  const file = openSync(path, flags | O_NONBLOCK);
  try {
    return work(file);
  } finally {
    closeSync(file);
  }
}

/** A file that somebody named on the command line. It may be anywhere, and a link, but it has to be a file, and of a size to expect. */
export function readNamed(path: string, most: number): Buffer {
  try {
    return using(path, O_RDONLY, (file) => readOpen(file, most));
  } catch (error) {
    throw new UsageError(`cannot read ${path}: ${(error as Error).message}`);
  }
}

/**
 * A file that another file names, by a path relative to `directory`. It has to be in there really: no part of the path may be
 * a link, so that a configuration somebody else wrote cannot take in a file of this computer. What was opened is compared
 * with what is at the path afterwards, in case somebody swapped a part of it in between.
 */
export function readContained(directory: string, path: string, most: number): Buffer {
  const where = join(directory, path);
  try {
    assertRelativePath(path);
    const root = realpathSync(directory);
    const steps = path.split("/");
    steps.forEach((_, index) => {
      if (lstatSync(join(root, ...steps.slice(0, index + 1))).isSymbolicLink()) throw new Error(`${steps.slice(0, index + 1).join("/")} is a symlink`);
    });
    const real = join(root, path);
    return using(real, O_RDONLY | O_NOFOLLOW, (file) => {
      const [opened, there] = [fstatSync(file), lstatSync(real)];
      if (realpathSync(real) !== real || opened.dev !== there.dev || opened.ino !== there.ino) throw new Error("it was moved while it was read");
      return readOpen(file, most);
    });
  } catch (error) {
    throw new UsageError(`cannot read ${where}: ${(error as Error).message}`);
  }
}

/** Refuses what is not UTF-8, instead of putting a replacement where it was. */
export function textOf(bytes: Uint8Array, what: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new UsageError(`cannot read ${what}: it is not UTF-8`);
  }
}

/**
 * JSON that somebody else wrote. Refuses what is nested so deep that walking it would end this process, and the one key that
 * can change what an object is.
 */
export function parseJson(text: string, what: string): unknown {
  if (isRawLog(text)) throw new UsageError(`${what} is a raw log. It has whatever an application printed, so it is shown to nobody and published nowhere`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    // The rest of what Node says repeats a piece of the file, and that may be a key that was given by mistake.
    const at = / at position \d+/.exec((error as Error).message)?.[0] ?? "";
    throw new UsageError(`${what} is not JSON${at}`);
  }
  for (let level = [value], depth = 0; level.length > 0; depth++) {
    if (depth > DEEPEST_JSON) throw new UsageError(`${what} cannot be used: it is nested more than ${DEEPEST_JSON} deep`);
    const next: unknown[] = [];
    for (const each of level) {
      if (typeof each !== "object" || each === null) continue;
      if (Object.hasOwn(each, "__proto__")) throw new UsageError(`${what} cannot be used: it has a key "__proto__"`);
      for (const inner of Object.values(each)) next.push(inner);
    }
    level = next;
  }
  return value;
}

export const readJsonFile = (path: string, most: number): unknown => parseJson(textOf(readNamed(path, most), path), path);
