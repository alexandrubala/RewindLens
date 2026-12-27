import { closeSync, constants, openSync } from "node:fs";
import { writeAll } from "../core/write-all.ts";
import type { ForkLabEvent } from "./events.ts";

export const RAW_LOG = "forklab.raw-log/1";
export const RAW_NAME = "raw.jsonl";
const MOST_BYTES = 16 * 1024 * 1024;

/** A raw log begins with this, so that no command takes one for something that may be shown. */
export const isRawLog = (text: string): boolean => text.startsWith(`{"schema":"${RAW_LOG}"`);

/**
 * Every event as it was, with all that an application printed. For whoever looks for a mistake, on this computer, and only where they
 * asked for it: a new file for its owner alone. It is no evidence, so that it ends early or cannot be written stops no run. That is said once.
 */
export function rawLog(path: string, { most = MOST_BYTES, problem }: { readonly most?: number; readonly problem: (why: string) => void }): { readonly write: (event: ForkLabEvent) => void; readonly close: () => void } {
  let file: number | null = null;
  let written = 0;
  const end = (why: string) => {
    if (file !== null) closeSync(file);
    file = null;
    problem(why);
  };
  const put = (value: object, room: number) => {
    if (file === null) return;
    const line = `${JSON.stringify(value)}\n`;
    const bytes = Buffer.byteLength(line);
    if (written + bytes > room) {
      writeAll(file, `${JSON.stringify({ ended: `the next event would have made this larger than ${most} bytes` })}\n`);
      return end(`it is as large as it may be, ${most} bytes, so the rest is not in it`);
    }
    writeAll(file, line);
    written += bytes;
  };
  const trying = (work: () => void) => {
    try {
      work();
    } catch (error) {
      end(error instanceof Error ? error.message : String(error));
    }
  };
  trying(() => {
    file = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    put({ schema: RAW_LOG, private: "It has whatever the application printed, and may have anybody's data or keys in it. It is for nobody else." }, most);
  });
  // The last line has to fit as well.
  return { write: (event) => trying(() => put(event, most - 200)), close: () => trying(() => (file !== null && closeSync(file), (file = null))) };
}
