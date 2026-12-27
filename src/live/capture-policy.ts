import { sha256 } from "../core/canonical.ts";
import { namesOfSecrets, secretsIn } from "../core/secrets.ts";
import { UsageError } from "../core/usage-error.ts";

/** Something that will be in a machine, and so in the memory and on the disks of whatever is captured from it. */
export interface Part {
  readonly what: string;
  readonly text: string;
  /** The same as data, where it is some. The names of its fields are looked at then. */
  readonly data?: unknown;
}

/** All that a run is about to put into machines. */
export interface Contents {
  /** Null when everything is declared to be made up. Else what is not, in words that can stand after "of". */
  readonly own: string | null;
  readonly parts: readonly Part[];
}

export type DataKind = "synthetic" | "own";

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
];
const UNSEEN = ["the files and the environment that the image brings along", "what the application draws or works out by itself"];

/**
 * Decides before anything is sent. A snapshot cannot be cleaned afterwards, and to clean the program before it is captured
 * would change the very moment that is to be captured. So what must not be in it must not get into the machine.
 */
export function assertMayBeCaptured({ own, parts }: Contents, { ownAllowed, key, now = new Date() }: { ownAllowed: boolean; key: string | undefined; now?: Date }): Inventory {
  const known = key === undefined ? [] : [key];
  for (const { what, text, data } of parts) {
    const [form] = secretsIn(text, known);
    if (form !== undefined) throw refusal(`${what} holds what looks like ${form}`);
    const [name] = namesOfSecrets(data);
    if (name !== undefined) throw refusal(`${what} has a value under the name ${name}`);
  }
  if (own !== null && !ownAllowed) {
    throw new UsageError(
      `nobody has declared that the data of ${own} is made up. A snapshot on a cluster keeps all of it, in memory and on disks, until it is removed.\n` +
        `If you may put it there, say so with --own-data. If it is made up, say so in the trace: "synthetic": true`,
    );
  }
  return {
    data: own === null ? "synthetic" : "own",
    holds: HOLDS,
    given: parts.map(({ what, text }) => ({ what, bytes: Buffer.byteLength(text), sha256: sha256(text) })),
    unseen: UNSEEN,
    expires: new Date(now.getTime() + KEPT_MS).toISOString(),
  };
}

const refusal = (why: string) => new UsageError(`${why}. Nothing was sent. Whatever is in a machine is in every snapshot and every fork of it, so put a made-up value there`);

export const formatInventory = ({ data, given, expires }: Inventory): string =>
  `CAPTURED   A snapshot holds all memory and every disk of its machine. In this run that is ${data === "own" ? "DATA OF YOUR OWN" : "data declared to be made up"}: ${given.map(({ what }) => what).join(", ")}, ` +
  `and what the image brings along. The cluster gives a snapshot no end. What is still there after ${expires} is overdue`;
