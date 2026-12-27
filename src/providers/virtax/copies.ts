import { closeSync, constants, fsyncSync, lstatSync, openSync, readdirSync, renameSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { UsageError } from "../../core/usage-error.ts";
import { writeAll } from "../../core/write-all.ts";
import type { Copies } from "./journal.ts";
import { addLines, goingOn, journalsIn, notOfHere, readJournal, type JournalFile } from "./recovery.ts";

/** Names the directory. There is no default: a second place is one only when somebody has seen to it that it is. */
export const COPY_VARIABLE = "REWIND_JOURNAL_COPY";

/**
 * A second directory for every journal, or a refusal. It has to be there, for this user alone, and on another device than the
 * first, as the system numbers them: two files on one disk are lost together.
 *
 * That the numbers differ shows no more than that. Two volumes of one disk have two numbers, and so has a network's file system whose
 * server is this very computer. Whether the second place outlives the first is for whoever has set it up to know.
 */
export function copiesIn(directory: string, journals: string, { deviceOf = (path: string) => statSync(path).dev, sync = fsyncSync }: { readonly deviceOf?: (path: string) => number; readonly sync?: (file: number) => void } = {}): Copies {
  const refuse = (why: string): never => {
    throw new UsageError(`${COPY_VARIABLE} names no place for a second copy of the journals: ${why}. Nothing was asked of a cluster`);
  };
  if (!isAbsolute(directory)) refuse("it has to be a whole path, from / on");
  let found;
  try {
    found = lstatSync(directory);
  } catch (error) {
    return refuse(`it cannot be looked at (${(error as NodeJS.ErrnoException).code ?? "no reason given"})`);
  }
  if (!found.isDirectory()) refuse("it is no directory");
  if ((found.mode & 0o077) !== 0 || (process.getuid !== undefined && found.uid !== process.getuid())) refuse("it is not for you alone, and the mark in a journal is what tells your things from other people's");
  if (resolve(directory) === resolve(journals) || deviceOf(directory) === deviceOf(journals)) refuse("it is on the same device as the first, so both would be lost together");
  return { directory: resolve(directory), sync };
}

/** How a journal and its copy stand to each other. Each line names the one before it, so of two that are whole one is the beginning of the other or they are not of one run. */
type Between = "same" | "copy-behind" | "journal-behind" | "apart";
function between({ lines: here }: JournalFile, { lines: there }: JournalFile): Between {
  const both = Math.min(here.length, there.length);
  // The digests in the lines make this one look at all of them.
  if (both === 0 || here[both - 1] !== there[both - 1]) return "apart";
  return here.length === there.length ? "same" : here.length > there.length ? "copy-behind" : "journal-behind";
}

/**
 * The journals of this computer, held against their copies. One that has lost lines which its copy has is not gone by any more: what
 * it does not know could be on the cluster. It is with the unreadable ones then, and so is one that is not there at all.
 */
export function heldAgainst(directory: string, copies: Copies | null): ReturnType<typeof journalsIn> {
  const { all, unreadable } = journalsIn(directory);
  if (copies === null) return { all, unreadable };
  const other = journalsIn(copies.directory);
  const nameOf = ({ path }: JournalFile) => basename(path);
  const copyOf = new Map(other.all.map((copy) => [nameOf(copy), copy]));
  const bad = [...unreadable.map(({ name, why }) => ({ name, why: copyOf.has(name) ? `${why}. ${hint(name)}` : why }))];
  const good: JournalFile[] = [];
  for (const journal of all) {
    const name = nameOf(journal);
    const copy = copyOf.get(name);
    const is = copy === undefined ? "same" : between(journal, copy);
    if (is === "journal-behind") bad.push({ name, why: `it has lost its last ${copy!.lines.length - journal.lines.length} lines, which its copy has. ${hint(name)}` });
    else if (is === "apart") bad.push({ name, why: "it and its copy say different things, so neither is gone by. Somebody has to look at both" });
    else good.push(journal);
  }
  const known = new Set(readable(directory));
  for (const [name, { entries }] of copyOf) if (!known.has(name) && !entries.closed) bad.push({ name, why: `it is not here any more, and its copy is, with ${entries.open().length} open. ${hint(name)}` });
  // A copy that is damaged hides nothing: what it is the copy of has been read. But it is no second place any more.
  for (const { name, why } of other.unreadable) bad.push({ name: `the copy of ${name}`, why });
  return { all: good, unreadable: bad };
}
const readable = (directory: string): string[] => {
  try {
    return readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
};
const hint = (name: string): string => `To have it from there: node src/cli.ts recover ${name.replace(/\.jsonl$/, "")} --from-copy`;

/**
 * Why nothing shows that this journal has all its lines, or null. A line that was lost from the middle is noticed by the next one, and
 * one from the end by nobody but the copy. So one that was begun with a copy is not enough without it for whoever removes by itself.
 */
export function withoutItsCopy({ path, header }: JournalFile, copies: Copies | null): string | null {
  if (header.copied !== true) return null;
  if (copies === null) return `it has a second copy, and ${COPY_VARIABLE} does not say where, so nothing shows that none of its last lines is lost`;
  try {
    readJournal(join(copies.directory, basename(path)));
    return null;
  } catch {
    return "its second copy is not there or cannot be read, so nothing shows that none of its last lines is lost";
  }
}

/** Adds to the copy what the journal has and it has not. To be done by whoever has claimed the journal. Says why it could not be, or null. */
export function bringUp(path: string, copies: Copies): string | null {
  try {
    const journal = readJournal(path);
    const at = join(copies.directory, basename(path));
    let copy: JournalFile;
    try {
      copy = readJournal(at);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // From before there was a second place.
      asNew(at, journal.lines);
      return null;
    }
    const is = between(journal, copy);
    if (is === "copy-behind") addLines(at, journal.lines.slice(copy.lines.length), copies.sync);
    return is === "same" || is === "copy-behind" ? null : "it and the journal do not agree";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Makes a journal whole again from its copy, only on the computer that it was begun on, and only once its process is shown to be
 * gone. A copy that survived its computer does not show that: that one may be cut off, asleep, and go on. So nobody takes a run
 * over by having its copy, however old that is. What there is of the journal here is added to, or put aside, and never written over.
 */
export function fromCopy(run: string, journals: string, copies: Copies, now = new Date()): { readonly path: string; readonly added: number; readonly aside: string | null } {
  const name = `${run}.jsonl`;
  const path = join(journals, name);
  const refuse = (why: string): never => {
    throw new UsageError(`the journal of ${run} was not taken from its copy: ${why}. Nothing was changed`);
  };
  let copy: JournalFile;
  try {
    copy = readJournal(join(copies.directory, name));
  } catch (error) {
    return refuse((error as NodeJS.ErrnoException).code === "ENOENT" ? "there is none" : `the copy cannot be read: ${(error as Error).message}`);
  }
  if (copy.header.run !== run || copy.last === null) refuse("the copy is not one of this run that shows whether a line is lost");
  const going = notOfHere(copy) ?? (copy.entries.handed === null ? goingOn(copy.header.process, copy.entries) : `it was handed over to ${copy.entries.handed}`);
  if (going !== null) refuse(going);
  let journal: JournalFile | null = null;
  let aside: string | null = null;
  try {
    journal = readJournal(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") aside = `${path}.damaged-${now.getTime()}`;
  }
  if (journal !== null) {
    const is = between(journal, copy);
    if (is === "apart") refuse("they say different things, and nobody here can tell which is right");
    if (is !== "journal-behind") refuse("nothing is missing from it");
    addLines(path, copy.lines.slice(journal.lines.length));
    return { path, added: copy.lines.length - journal.lines.length, aside };
  }
  if (aside !== null) renameSync(path, aside);
  asNew(path, copy.lines);
  return { path, added: copy.lines.length, aside };
}

function asNew(path: string, lines: readonly string[]): void {
  const file = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeAll(file, `${lines.join("\n")}\n`);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}
