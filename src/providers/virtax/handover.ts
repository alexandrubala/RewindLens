import { randomUUID, type KeyObject } from "node:crypto";
import { closeSync, constants, fsyncSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { sha256 } from "../../core/canonical.ts";
import { assertSigned, signed, type Signed } from "../../core/signing.ts";
import { UsageError } from "../../core/usage-error.ts";
import { writeAll } from "../../core/write-all.ts";
import { append, assertRecoverable, claim, readJournal, release, thisMachine } from "./recovery.ts";

/** What the computer that began a run says when it gives it up. */
export interface HandoverStatement {
  readonly schema: "forklab.handover/1";
  readonly run: string;
  readonly apiSha256: string;
  readonly from: string;
  readonly to: string;
  /** Of the journal as it is handed over, byte for byte. */
  readonly journalSha256: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly nonce: string;
}

/** To be carried to the other computer by whoever runs both. It has the journal in it, and with that the mark of the run. */
export interface Handover extends Signed<HandoverStatement> {
  readonly journal: string;
}

export const HANDOVER = "forklab.handover/1";
export const HANDOVER_LASTS_MS = 60 * 60 * 1000;
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

/**
 * Gives a run to another computer, for when this one goes away. Only what could be recovered here can be given: the process of the
 * run is gone, which nobody but this computer can show. From then on this computer refuses to recover it, so there is never a time
 * when both may, also when the other one never takes it.
 */
export function handOver(path: string, { to, key, apiSha256, now = new Date() }: { readonly to: string; readonly key: KeyObject; readonly apiSha256: string; readonly now?: Date }): Handover {
  if (!NAME.test(to)) throw new UsageError("a run is handed over to a computer by the name that it calls itself, as `hostname` tells there. Nothing was handed over");
  if (to === hostname()) throw new UsageError("that is this computer, which has the run already. Nothing was handed over");
  assertRecoverable(readJournal(path), apiSha256);
  const token = claim(path);
  const at = now.toISOString();
  try {
    const journal = readJournal(path);
    assertRecoverable(journal, apiSha256);
    if (journal.last === null) throw new UsageError("this journal is of the earlier kind, in which a line that is lost is not noticed. It is recovered here or not at all");
    if (journal.entries.closed) throw new UsageError(`run ${journal.header.run} was finished meanwhile. Nothing was handed over`);
    append(path, [{ at, released: token }, { at, handed: to }]);
  } catch (error) {
    release(path, token);
    throw error;
  }
  return handoverOf(path, { key, now });
}

/** The same once more, for a run that was handed over and whose file was lost on the way. It is still for that computer alone. */
export function handoverOf(path: string, { key, now = new Date() }: { readonly key: KeyObject; readonly now?: Date }): Handover {
  const { header, entries } = readJournal(path);
  if (entries.handed === null) throw new UsageError(`run ${header.run} was not handed over`);
  const text = readFileSync(path, "utf8");
  const statement: HandoverStatement = {
    schema: HANDOVER, run: header.run, apiSha256: header.apiSha256, from: hostname(), to: entries.handed, journalSha256: sha256(text),
    issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + HANDOVER_LASTS_MS).toISOString(), nonce: randomUUID(),
  };
  return { ...signed(HANDOVER, statement, key), journal: text };
}

/**
 * Takes a run that another computer has given up. It goes by the signature and not by who brings the file, and takes each run once:
 * its journal is a new file here, and where there is one already nothing is written over. It removes nothing from the cluster. That
 * is `recover` again, with a plan that somebody has read.
 */
export function takeOver(given: unknown, directory: string, { trusted, apiSha256, now = new Date() }: { readonly trusted: KeyObject; readonly apiSha256: string; readonly now?: Date }): string {
  const refuse = (why: string): never => {
    throw new UsageError(`this run was not taken over: ${why}`);
  };
  let statement: HandoverStatement;
  try {
    statement = assertSigned<HandoverStatement>(HANDOVER, given, trusted);
  } catch (error) {
    return refuse((error as Error).message);
  }
  const { journal } = given as Handover;
  if (statement.schema !== HANDOVER || typeof journal !== "string") return refuse("it is no handover");
  if (statement.to !== hostname()) return refuse(`it is for ${statement.to}, and this is ${hostname()}`);
  if (statement.apiSha256 !== apiSha256) return refuse("it was on another cluster than the one at VIRTAX_API");
  if (!(Date.parse(statement.issuedAt) <= now.getTime() + 5 * 60_000) || !(now.getTime() < Date.parse(statement.expiresAt))) return refuse("it holds for an hour, and that is over or has not begun. The other computer can make it again");
  if (sha256(journal) !== statement.journalSha256) return refuse("the journal in it is not the one that was signed");
  if (!/^[\w.-]{1,200}$/.test(statement.run) || statement.run.startsWith(".")) return refuse("its run has no name that a file can have");
  const path = join(directory, `${statement.run}.jsonl`);
  let file: number;
  try {
    file = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    return refuse((error as NodeJS.ErrnoException).code === "EEXIST" ? "a journal of this run is here already" : `its journal cannot be written here: ${(error as Error).message}`);
  }
  try {
    writeAll(file, journal);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  try {
    const { header, entries } = readJournal(path);
    if (header.run !== statement.run || header.apiSha256 !== statement.apiSha256 || entries.handed !== statement.to) refuse("the journal in it says something else than what was signed");
    append(path, [{ at: now.toISOString(), taken: statement.to, keyId: (given as Handover).keyId, machine: thisMachine() }]);
  } catch (error) {
    // It was made a moment ago, by this very call, and says nothing that the file it came from does not say.
    unlinkSync(path);
    throw error;
  }
  return path;
}
