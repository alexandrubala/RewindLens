import { sha256 } from "../core/canonical.ts";
import { personalIn } from "../core/personal.ts";
import { isKeptForSecrets, secretIn, secretInData, secretInWords } from "../core/secrets.ts";
import { UsageError } from "../core/usage-error.ts";
import type { TraceEvent } from "../causal/trace.ts";
import { assertRead } from "./approved.ts";
import { imageKindOf, type ImageKind } from "./images.ts";

/** Something that will be in a machine, and so in the memory and on the disks of whatever is captured from it. */
export interface Part {
  readonly what: string;
  readonly text: string;
  /** The same as data, where it is some. Text that is JSON is taken apart without this too. */
  readonly data?: unknown;
  /** The same as the words of a command. Each is looked at by itself, since one of them can be a whole configuration. */
  readonly words?: readonly string[];
  /** Where it is a file, its path. */
  readonly path?: string;
  /** Where it is what a machine is called, that. It gets into the machine, and so into what is captured of it. */
  readonly machine?: string;
  /** Where it is events for an application, those. */
  readonly events?: readonly TraceEvent[];
  /** Where it is repairs, the application after each. */
  readonly repaired?: readonly string[];
}

/** All that a run is about to put into machines. */
export interface Contents {
  /** Null when everything is declared to be made up. Else what is not, in words that can stand after "of". */
  readonly own: string | null;
  readonly parts: readonly Part[];
}

/** More than this is not looked through, and so it is not sent. */
export const MOST_SCANNED = 32 * 1024 * 1024;

/** `declared-synthetic`: somebody said that it is made up, and since version 6 all of it was read here too. `own`: only in reports of earlier versions. */
export type DataKind = "declared-synthetic" | "own";

/** What a point of this run holds, for whoever has to decide whether it may lie on that cluster. No values, only what they are. */
export interface Inventory {
  readonly data: DataKind;
  readonly holds: readonly string[];
  readonly given: readonly { readonly what: string; readonly bytes: number; readonly sha256: string }[];
  /** Not looked into from here. */
  readonly unseen: readonly string[];
  /** When whatever is left of this run is overdue. Nothing on the cluster acts on it. */
  readonly expires: string;
}

/** How long anything of a run may lie on a cluster before it is called overdue. */
export const KEPT_MS = 24 * 60 * 60 * 1000;

const HOLDS = [
  "all memory of the machine, with the application, its data and whatever keys it holds at that moment",
  "the state of its processors",
  "every disk, deleted files that were not overwritten included",
  "the arguments and the environment of every process",
  "a copy in the cluster's own records of the command, the arguments and the environment of the machine, for everybody with a key to read",
];
const UNSEEN = [
  "the files that the image brings along",
  "what the application draws or works out by itself",
  "whether data that was declared to be made up is",
  "a secret without a known form or a telling name, and whatever is packed, encoded or encrypted",
  "what is about a person and has no form that gives it away, as a name has none",
  "whether the cluster's storage is encrypted, and whether what is removed from it can still be read there",
];

export interface Allowed {
  readonly key: string | undefined;
  readonly now?: Date;
}

/**
 * Decides before anything is sent. A snapshot cannot be cleaned afterwards, and to clean the program before it is captured
 * would change the very moment that is to be captured. So what must not be in it must not get into the machine.
 */
export function assertMayBeCaptured({ own, parts }: Contents, { key, now = new Date() }: Allowed): Inventory {
  const personal = lookThrough(parts, key);
  if (own === null && personal !== null) {
    throw new UsageError(
      `${personal.what} is declared to be made up, and it holds what looks like ${personal.why}. So nobody can go by what was declared. Nothing was sent.\n` +
        "If it is made up all the same, take an address or a number that is kept free for examples, as at example.com. If it is not, it stays on this computer:\n" +
        "a snapshot would keep it, and every fork would start with it. No word is taken for it, and --own-data does not change that",
    );
  }
  if (own !== null) {
    throw new UsageError(
      `nobody has declared that the data of ${own} is made up. A snapshot on a cluster keeps all of it, in memory and on disks, until it is removed, and every fork starts with all of it.\n` +
        "No word is taken for it, and --own-data does not change that: nothing here can make data anonymous, encrypt a snapshot, or erase one for certain.\n" +
        "On this computer it runs as it is: --provider mock, and for diagnose and reproduce also --provider container",
    );
  }
  return {
    data: "declared-synthetic",
    holds: HOLDS,
    given: parts.map(({ what, text }) => ({ what, bytes: Buffer.byteLength(text), sha256: sha256(text) })),
    unseen: UNSEEN,
    expires: new Date(now.getTime() + KEPT_MS).toISOString(),
  };
}

/**
 * Refuses a secret, and says where the first thing is that looks personal. A look that fails or would never end finds nothing, and
 * that is not the same as that nothing is there: then nothing is sent either. The failure is not repeated, since it could quote the text.
 */
function lookThrough(parts: readonly Part[], key: string | undefined): { readonly what: string; readonly why: string } | null {
  const known = key === undefined ? [] : [key];
  const bytes = parts.reduce((sum, { text }) => sum + Buffer.byteLength(text), 0);
  if (bytes > MOST_SCANNED) throw refusal(`all that would go into the machines is ${bytes} bytes, and at most ${MOST_SCANNED} are looked through`);
  let personal: { what: string; why: string } | null = null;
  for (const { what, text, data, words, path } of parts) {
    if (path !== undefined && isKeptForSecrets(path)) throw refusal(`${what} is a file that programs keep secrets in`);
    let why: string | null;
    try {
      why = (words === undefined ? null : secretInWords(words, known)) ?? secretIn(text, known) ?? secretInData(data, known);
      const person: string | null = personal === null ? personalIn(text) : null;
      if (person !== null) personal = { what, why: person };
    } catch {
      throw refusal(`${what} could not be looked through`);
    }
    if (why !== null) throw refusal(`${what} ${why}`);
  }
  return personal;
}

/** The same, and whose image it is that the machines are made from. */
export interface Checked extends Inventory {
  readonly image: ImageKind;
}

/**
 * All that is decided before a cluster is called at all, for a smoke test as for everything that takes its proof. First what must
 * not even be named, then whose it is, and at last whether each part is one that was read here: only that keeps out what has no
 * form to be found by. `VirtaxRun` asks the same of everything once more as it goes, so no other way in is left open by this one.
 */
export function preflight({ own, parts }: Contents, image: string, { ownData = false, ownImage = false, ...allowed }: Allowed & { readonly ownData?: boolean | undefined; readonly ownImage?: boolean | undefined }): Checked {
  const inventory = assertMayBeCaptured({ own, parts: [...parts, { what: "the image reference", text: image }] }, allowed);
  const kind = imageKindOf(image);
  const word = ownData ? "--own-data" : ownImage ? "--own-image" : null;
  if (word !== null) throw new UsageError(`${word} is not taken for a cluster any more: nothing but what was read here gets into a machine there, and no word stands for that. Nothing was sent. Leave it out, or run this on this computer`);
  assertRead(parts);
  return { ...inventory, image: kind };
}

const refusal = (why: string) => new UsageError(`${why}. Nothing was sent. Whatever is in a machine is in every snapshot and every fork of it, so take it out before it gets there: leave the value empty, or write [redacted] in its place`);

export const formatInventory = ({ given, expires }: Inventory): string =>
  `CAPTURED   A snapshot holds all memory and every disk of its machine, and every fork starts with all of that. In this run that is made-up data of this repository, each part by the digest it was read with: ` +
  `${given.map(({ what }) => what).join(", ")}, and what the image brings along. The cluster gives a snapshot no end. What is still there after ${expires} is overdue`;
