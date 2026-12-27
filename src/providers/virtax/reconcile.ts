import type { Client } from "virtax";
import { Database, LEASES, Leases, type Lease } from "../../core/database.ts";
import { asLines } from "../../core/visible.ts";
import { labelledOn, type Labelled } from "../leftovers.ts";
import type { Calls } from "./calls.ts";
import { heldAgainst } from "./copies.ts";
import type { Copies } from "./journal.ts";
import { goingOn, isOpen, matchIn, type JournalFile } from "./recovery.ts";
import type { Kind } from "./sweep.ts";
import { RUN_LABEL } from "./virtax-run.ts";

/** What is known of a thing on the cluster that carries the label of a run. */
export type Standing =
  /** Its run is going on, or may be. */
  | "in-use"
  /** Its run is over and has not seen it removed. `recover` can, by its journal. */
  | "left"
  /** Its journal says that it is gone, was refused, or was never made, or that nothing is left at all. It came late. */
  | "late"
  /** It has the mark of a journal here, and that journal does not know it. So a line of it was lost, or somebody copied the mark. */
  | "not-in-journal"
  /** It has the name and the mark of one intent, and so has another thing. Which of them that intent made, nobody here can tell. */
  | "disputed"
  /** The label of a run of this computer, without the mark of its journal. */
  | "without-mark"
  /** No journal here that can be read is about it. It may be somebody else's. */
  | "unknown-run";

export interface Finding extends Labelled {
  readonly standing: Standing;
  /** The day that its own label names is over. */
  readonly overdue: boolean;
  /** When this computer first saw it, which is not when it was made. */
  readonly firstSeen: string;
}

/** Asked for without an answer by a run that is over, and not on the cluster now. It stays here for as long as its journal is open. */
export interface Outstanding {
  readonly run: string;
  readonly kind: string;
  readonly name: string;
  readonly askedAt: string;
}

export interface Look {
  readonly at: string;
  readonly found: readonly Finding[];
  readonly outstanding: readonly Outstanding[];
  /** Runs that are over, whose things the cluster does not list, and whose journals are open still. */
  readonly unseen: readonly { readonly run: string; readonly id: string; readonly kind: string }[];
  /** Journals that say nothing, by name. Whatever is of theirs is under `unknown-run`. */
  readonly unreadable: readonly { readonly name: string; readonly why: string }[];
}

export const needsSomebody = ({ found, outstanding, unseen, unreadable }: Look): boolean => found.some(({ standing, overdue }) => standing !== "in-use" || overdue) || outstanding.length + unseen.length + unreadable.length > 0;

const SCHEMA = `${LEASES};
  CREATE TABLE sightings (api TEXT NOT NULL, id TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, PRIMARY KEY (api, id)) STRICT`;

/** What earlier looks have seen. It is a memory for people, and nothing is ever removed because of it. */
export class Sightings {
  readonly #db: Database;
  readonly leases: Leases;

  constructor(path: string, now?: () => number) {
    this.#db = new Database(path, { schema: SCHEMA, version: 1 });
    this.leases = new Leases(this.#db, now);
  }

  /** In one step, and only for whoever holds the lease: a look that took too long must not write over a later one. */
  note(lease: Lease, api: string, ids: readonly string[], at: string): Map<string, string> {
    return this.#db.change(() => {
      this.leases.held(lease);
      for (const id of ids) this.#db.run("INSERT INTO sightings VALUES (?, ?, ?, ?) ON CONFLICT (api, id) DO UPDATE SET last_seen = excluded.last_seen", api, id, at, at);
      return new Map(this.#db.all("SELECT id, first_seen FROM sightings WHERE api = ?", api).map((row) => [row["id"] as string, row["first_seen"] as string]));
    });
  }

  close(): void {
    this.#db.close();
  }
}

export interface ReconcileOptions {
  readonly client: Client;
  readonly calls: Pick<Calls, "read">;
  readonly journals: string;
  /** Where the second copies of the journals are, or null. */
  readonly copies?: Copies | null;
  readonly apiSha256: string;
  readonly sightings: Sightings;
  /** Who looks. Two at once would do no harm, and only one of them writes down what it saw. */
  readonly holder: string;
  readonly leaseMs?: number;
  readonly now?: () => Date;
}

export class AlreadyLooking extends Error {}

/**
 * Compares every journal of this computer with everything on the cluster that has the label of a run. It asks and writes down when a
 * thing was first seen, and has no way to remove anything: what is to go is named by `recover`, of one run, in a plan that somebody
 * reads. Without an answer to any of its questions it has no result, since half a list would look like good news.
 */
export async function reconcile({ client, calls, journals, copies = null, apiSha256, sightings, holder, leaseMs = 120_000, now = () => new Date() }: ReconcileOptions): Promise<Look> {
  const lease = sightings.leases.take(`reconcile ${apiSha256}`, holder, leaseMs);
  if (lease === null) throw new AlreadyLooking("another process is looking at this cluster now. Nothing was asked");
  try {
    // First the cluster and then the journals. A run writes down what it asks for before it does, so what is new is in them by then.
    const things = await labelledOn(client, RUN_LABEL, calls);
    const { all, unreadable } = heldAgainst(journals, copies);
    const here = all.filter(({ header }) => header.apiSha256 === apiSha256);
    const at = now().toISOString();
    const first = sightings.note(lease, apiSha256, things.map(({ id }) => id), at);
    const found = things.map((thing): Finding => ({
      ...thing, standing: standingOf(thing, here, things), firstSeen: first.get(thing.id)!,
      overdue: typeof thing.expires === "string" && !(Date.parse(thing.expires) >= now().getTime()),
    }));
    const listed = new Set(things.map(({ id }) => id));
    const over = here.filter((journal) => !isGoing(journal));
    return {
      at, found, unreadable,
      outstanding: over.flatMap(({ entries }) => entries.open().filter(({ id, run, name, kind }) => id === null && !things.some((thing) => thing.run === run && thing.type === kind && thing.name === name)).map(({ run, kind, name, askedAt }) => ({ run, kind, name, askedAt }))),
      unseen: over.flatMap(({ header, entries }) => entries.open().flatMap(({ id, kind }) => (id === null || listed.has(id) ? [] : [{ run: header.run, id, kind }]))),
    };
  } finally {
    sightings.leases.release(lease);
  }
}

/** Handed over is as good as going on: somebody else sees to it. */
export const isGoing = ({ header, entries }: JournalFile): boolean => entries.handed !== null || (!entries.ended && goingOn(header.process, entries) !== null);

const thingOf = ({ type, id, name, run }: Labelled) => ({ kind: type as Kind, id, name, run });

export function standingOf(thing: Labelled, journals: readonly JournalFile[], things: readonly Labelled[]): Standing {
  const marked = journals.find(({ header }) => thing.owner === header.owner);
  if (marked === undefined) return journals.some(({ header, entries }) => header.run === thing.run || entries.all().some(({ run }) => run === thing.run)) ? "without-mark" : "unknown-run";
  const { entries } = marked;
  const is = matchIn(entries, thingOf(thing), things.filter(({ owner }) => owner === marked.header.owner).map(thingOf));
  if (is === "unknown") return "not-in-journal";
  if (is === "disputed") return isGoing(marked) ? "in-use" : "disputed";
  if (!isOpen(is)) return "late";
  return isGoing(marked) ? "in-use" : "left";
}

const SAYS: Readonly<Record<Standing, string>> = {
  "in-use": "In use, by a run that is going on or may be",
  left: "Left by a run that is over. To see a plan: node src/cli.ts recover <run>",
  late: "There, though its journal says that it is gone or was never made. It came late, or somebody made it again. To see a plan: node src/cli.ts recover <run>",
  disputed: "Of two or more with one name and mark, of which a run asked for one. None is taken for it until somebody names it by its id: node src/cli.ts recover <run> --adopt <id>",
  "not-in-journal": "With the mark of a journal that does not know it, so that journal has lost a line, or the mark was copied",
  "without-mark": "With the label of a run of this computer, and without the mark of its journal",
  "unknown-run": "Of a run that this computer has no journal of. It may be somebody else's",
};

export function formatLook(look: Look): string {
  const part = (title: string, rows: readonly string[]) => (rows.length === 0 ? [] : [title, ...rows]);
  return asLines([
    `Looked at  ${look.at}`,
    ...(Object.keys(SAYS) as Standing[]).flatMap((standing) => part(SAYS[standing], look.found.filter((each) => each.standing === standing).map(({ type, id, name, run, firstSeen, overdue, expires }) =>
      `  ${type.padEnd(7)}  ${id}  ${name}  ${run}  first seen here ${firstSeen}${overdue ? `  OVERDUE since ${expires}` : ""}`))),
    ...part("Asked for without an answer, and not there. It may still come", look.outstanding.map(({ kind, name, run, askedAt }) => `  ${kind.padEnd(7)}  ${name}  ${run}  asked for at ${askedAt}`)),
    ...part("Made by a run that is over, and not in the lists. That a list has not got it does not show that it is gone", look.unseen.map(({ kind, id, run }) => `  ${kind.padEnd(7)}  ${id}  ${run}`)),
    ...part("Journals that cannot be read, so whatever they are about is somebody else's as far as this can tell", look.unreadable.map(({ name, why }) => `  ${name}: ${why}`)),
    ...(needsSomebody(look) ? [] : ["Nothing here is left by a run that is over"]),
    "Nothing was removed, and nothing of this list ever is by itself.",
  ]);
}
