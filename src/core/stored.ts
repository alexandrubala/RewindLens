import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { asLines, oneLine } from "./visible.ts";

/** What lies under one name in the data directory. */
export interface Stored {
  readonly name: string;
  /** Of a run, or of a kind of file. Zero for a file that lies there by itself. */
  readonly entries: number;
  readonly files: number;
  readonly bytes: number;
  /** When the last of it was changed. */
  readonly changedAt: Date;
  /** Files and directories that other users of this computer may read or enter. */
  readonly open: number;
}

/** Looks at everything there, follows no link and changes nothing. A directory that is not there holds nothing. */
export async function storedIn(directory: string): Promise<Stored[]> {
  const look = async (path: string): Promise<Omit<Stored, "name" | "entries">> => {
    const found = await lstat(path);
    const own = { files: found.isDirectory() ? 0 : 1, bytes: found.isDirectory() ? 0 : found.size, changedAt: found.mtime, open: !found.isSymbolicLink() && (found.mode & 0o077) !== 0 ? 1 : 0 };
    if (!found.isDirectory()) return own;
    let all = own;
    for (const name of await readdir(path)) {
      const { files, bytes, changedAt, open } = await look(join(path, name));
      all = { files: all.files + files, bytes: all.bytes + bytes, changedAt: changedAt > all.changedAt ? changedAt : all.changedAt, open: all.open + open };
    }
    return all;
  };
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return await Promise.all(names.sort().map(async (name) => {
    const path = join(directory, name);
    return { name, entries: (await lstat(path)).isDirectory() ? (await readdir(path)).length : 0, ...(await look(path)) };
  }));
}

const size = (bytes: number) => (bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`);

export function formatStored(stored: readonly Stored[], directory: string): string {
  if (stored.length === 0) return `Nothing is stored in ${oneLine(directory)}`;
  const width = Math.max(...stored.map(({ name }) => oneLine(name).length));
  const sum = (of: (one: Stored) => number) => stored.reduce((total, one) => total + of(one), 0);
  const open = sum((one) => one.open);
  return asLines([
    `${size(sum(({ bytes }) => bytes))} in ${sum(({ files }) => files)} files, stored in ${directory}`,
    ...stored.map(({ name, entries, bytes, changedAt }) => `  ${oneLine(name).padEnd(width)}  ${String(entries || "-").padStart(5)}  ${size(bytes).padStart(11)}  last changed ${changedAt.toISOString().slice(0, 10)}`),
    ...(open === 0 ? [] : [`Other users of this computer may read or enter ${open} of these files and directories. What is written now is for you alone. For what was there before: chmod -R go-rwx <directory>`]),
    "Nothing was changed or removed. Evidence that something refers to is among them, so what can go is for you to say.",
  ]);
}
