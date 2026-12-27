// Journals as another process, or another time, would have left them: their lines are changed or added, and then each names the
// one before it again. A test that wants a chain that is broken writes to the file by itself.
import { readFile, writeFile } from "node:fs/promises";
import { sha256 } from "../../src/core/canonical.ts";
import { chained } from "../../src/providers/virtax/journal.ts";

export async function rewritten(path: string, change: (lines: Record<string, any>[]) => object[]): Promise<void> {
  const lines = (await readFile(path, "utf8")).trimEnd().split("\n").map((line) => {
    const { prev: _prev, ...rest } = JSON.parse(line);
    return rest;
  });
  let last: string | null = null;
  const texts = change(lines).map((line) => {
    const text: string = last === null ? JSON.stringify(line) : chained(JSON.stringify(line), last);
    last = sha256(text);
    return `${text}\n`;
  });
  await writeFile(path, texts.join(""));
}

/** Writes lines into a journal as another process would have, long ago. */
export const note = async (path: string, ...added: object[]): Promise<void> => await rewritten(path, (lines) => [...lines, ...added.map((line) => ({ at: "2020-01-01T00:00:00.000Z", ...line }))]);
