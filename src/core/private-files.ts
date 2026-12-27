import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { jsonlFile } from "../experiment/events.ts";

/** Where everything is kept that runs leave behind: `.forklab` beside the program, or where REWIND_DATA says. */
export const dataDirectory = (env: Readonly<Record<string, string | undefined>>, root: string): string => resolve(env["REWIND_DATA"]?.trim() || join(root, ".forklab"));

/** What a report says of machines, processes and clusters is nobody else's business on a computer that others use too. */
export async function privateDirectory(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  return path;
}

/** Writes a file that only its owner can read, also where one with this name was open to others before. Never through a link. */
export async function writePrivate(path: string, text: string): Promise<void> {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    // In this order, so that not a word of it is ever there for others to read.
    await file.chmod(0o600);
    await file.truncate();
    try {
      await file.writeFile(text);
    } catch (error) {
      // Half a report is none, and must not look like one.
      await file.truncate().catch(() => {});
      throw error;
    }
  } finally {
    await file.close();
  }
}

/**
 * Does `work` with a directory of its own and a log in it. `close` is called once whatever goes wrong, and that includes
 * making the directory: whoever comes here has something open already.
 */
export async function inDirectory<Result>(directory: string, close: () => Promise<void> | undefined, work: (log: ReturnType<typeof jsonlFile>) => Promise<Result>): Promise<Result> {
  try {
    await privateDirectory(directory);
    const log = jsonlFile(join(directory, "events.jsonl"));
    try {
      return await work(log);
    } finally {
      log.close();
    }
  } finally {
    await close();
  }
}
