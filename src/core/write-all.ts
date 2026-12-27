import { closeSync, constants, fsyncSync, openSync, writeSync } from "node:fs";

/** Writes all of it, however little a write takes at once. */
export function writeAll(file: number, text: string): void {
  const bytes = Buffer.from(text);
  for (let written = 0; written < bytes.length; ) written += writeSync(file, bytes, written);
}

/** Makes a file that is on the disk when this returns. It follows no link, and what is there already stays as it is: then it throws. */
export function writeNew(path: string, text: string, mode = 0o600): void {
  const file = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    writeAll(file, text);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}
