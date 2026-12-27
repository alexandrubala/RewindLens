import { writeSync } from "node:fs";

/** Writes all of it, however little a write takes at once. */
export function writeAll(file: number, text: string): void {
  const bytes = Buffer.from(text);
  for (let written = 0; written < bytes.length; ) written += writeSync(file, bytes, written);
}
