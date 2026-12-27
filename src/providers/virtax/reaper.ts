import type { Client } from "virtax";
import { Database, LEASES, Leases, type Lease } from "../../core/database.ts";
import { asLines } from "../../core/visible.ts";
import { labelledOn } from "../leftovers.ts";
import { CallFailed, Calls, outcomeOf, TookTooLong, type Outcome } from "./calls.ts";
import { bringUp, heldAgainst, withoutItsCopy } from "./copies.ts";
import type { Copies } from "./journal.ts";
import { isGoing, standingOf } from "./reconcile.ts";
import { carryOut, digestOfPlan, goingOn, notOfHere, planFor, readJournal, type JournalFile, type Plan } from "./recovery.ts";
import { RUN_LABEL } from "./virtax-run.ts";

const MINUTE = 60_000;
/** The longest that a run waits for its next turn. What had no answer is looked for this often, for as long as its journal is open. */
export const LONGEST_MS = 60 * MINUTE;
/** So many times in a row without an answer, and the cluster is left alone for a while. */
const BREAKS_AFTER = 3;
/** More than any run here makes. A plan with more is one that somebody should read. */
const MOST_THINGS = 200;

/** Twice as long after each failure, up to an hour. */
export const pauseAfter = (failures: number): number => Math.min(LONGEST_MS, MINUTE * 2 ** Math.min(failures - 1, 10));

const SCHEMA = `${LEASES};
  CREATE TABLE turns (api TEXT NOT NULL, run TEXT NOT NULL, failures INTEGER NOT NULL, next_at INTEGER NOT NULL, said TEXT NOT NULL, PRIMARY KEY (api, run)) STRICT;
  CREATE TABLE circuits (api TEXT PRIMARY KEY, failures INTEGER NOT NULL, closed_until INTEGER NOT NULL, said TEXT NOT NULL) STRICT`;

interface Turn {
  readonly failures: number;
  readonly nextAt: number;
  readonly said: string;
}

/**
 * When each run has its next turn, and whether the cluster is to be asked at all. It is in a file, so that whoever starts this anew
 * goes on where it was, and does not begin again with a cluster that has just been given a rest. Losing this file costs nothing
 * but that: what is on the cluster stands in the journals, and nothing here says that anything is gone.
 */
export class Turns {
  readonly #db: Database;
  readonly leases: Leases;
  readonly #now: () => number;

  constructor(path: string, now: () => number = Date.now) {
    this.#db = new Database(path, { schema: SCHEMA, version: 1 });
    this.leases = new Leases(this.#db, now);
    this.#now = now;
  }

  of(api: string, run: string): Turn {
    const row = this.#db.one("SELECT failures, next_at, said FROM turns WHERE api = ? AND run = ?", api, run);
    return row === undefined ? { failures: 0, nextAt: 0, said: "" } : { failures: row["failures"] as number, nextAt: row["next_at"] as number, said: row["said"] as string };
  }

  /** Each of these only for whoever holds the lease: one that took too long must not write over what came after it. */
  after(lease: Lease, api: string, run: string, { failures, waitMs, said }: { readonly failures: number; readonly waitMs: number; readonly said: string }): void {
    this.#held(lease, () => this.#db.run("INSERT INTO turns VALUES (?, ?, ?, ?, ?) ON CONFLICT (api, run) DO UPDATE SET failures = excluded.failures, next_at = excluded.next_at, said = excluded.said", api, run, failures, this.#now() + waitMs, said));
  }

  over(lease: Lease, api: string, run: string): void {
    this.#held(lease, () => this.#db.run("DELETE FROM turns WHERE api = ? AND run = ?", api, run));
  }

  /** Until when the cluster is left alone, or null. */
  rest(api: string): { readonly until: number; readonly said: string } | null {
    const row = this.#db.one("SELECT closed_until, said FROM circuits WHERE api = ?", api);
    return row === undefined || (row["closed_until"] as number) <= this.#now() ? null : { until: row["closed_until"] as number, said: row["said"] as string };
  }

  silent(lease: Lease, api: string, said: string): void {
    this.#held(lease, () => {
      const failures = ((this.#db.one("SELECT failures FROM circuits WHERE api = ?", api)?.["failures"] as number | undefined) ?? 0) + 1;
      const until = failures < BREAKS_AFTER ? 0 : this.#now() + pauseAfter(failures - BREAKS_AFTER + 1);
      this.#db.run("INSERT INTO circuits VALUES (?, ?, ?, ?) ON CONFLICT (api) DO UPDATE SET failures = excluded.failures, closed_until = excluded.closed_until, said = excluded.said", api, failures, until, said);
    });
  }

  answered(lease: Lease, api: string): void {
    this.#held(lease, () => this.#db.run("DELETE FROM circuits WHERE api = ?", api));
  }

  #held(lease: Lease, work: () => void): void {
    this.#db.change(() => {
      this.leases.held(lease);
      work();
    });
  }

  close(): void {
    this.#db.close();
  }
}

/** What became of one run in one look. Only `finished` says that nothing of it is left. */
export type Fate =
  /** Every thing that its journal knows was asked for by its id, and there is none. */
  | "finished"
  /** Only looked at, since nobody asked for more. */
  | "would-be-removed"
  /** Something had no answer and is not there. It is looked for again, however long that takes. */
  | "still-awaited"
  /** Not all of it went. It has its turn again later. */
  | "not-finished"
  /** Its turn is later, or there were too many before it. */
  | "later"
  /** Nothing here may decide about it. Somebody has to. */
  | "for-somebody";

export interface Reaping {
  readonly run: string;
  readonly fate: Fate;
  readonly why: string | null;
  readonly plan: Pick<Plan, "remove" | "unseen" | "stays"> | null;
  readonly removed: readonly string[];
  readonly left: readonly { readonly id: string; readonly why: string }[];
  readonly nextAt: string | null;
}

export interface Reaped {
  readonly at: string;
  /** Whether anything could be removed in this look at all. */
  readonly removing: boolean;
  /** Why nothing is known of the cluster, or null. Then there is nothing else in here. */
  readonly unknown: { readonly why: string; readonly restUntil: string | null } | null;
  readonly runs: readonly Reaping[];
  /** Runs that are going on. Nothing of theirs was asked for by its id. */
  readonly going: number;
  readonly overdue: readonly { readonly run: string; readonly id: string; readonly expires: string }[];
  /** On the cluster with the label of a run, and in no journal here that vouches for it. */
  readonly strange: number;
  readonly unreadable: readonly { readonly name: string; readonly why: string }[];
}

export interface ReapOptions {
  /** Opened only once it is clear that the cluster is to be asked. */
  readonly open: () => Promise<{ readonly client: Client; close(): Promise<void> }>;
  readonly journals: string;
  /** Where the second copies of the journals are, or null. */
  readonly copies?: Copies | null;
  readonly apiSha256: string;
  readonly turns: Turns;
  readonly holder: string;
  /** Without this it says what it would do, and has no way to do it. */
  readonly remove?: boolean;
  /** Runs in one look. */
  readonly most?: number;
  /** For one run, and twice that at the most: once for its plan and once for its removal. */
  readonly attemptMs?: number;
  readonly waitMs?: number;
  readonly settleMs?: number;
  readonly callMs?: number;
  readonly retryMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

export class AlreadyReaping extends Error {}

/**
 * Why nothing of this run may be removed without somebody who reads its plan, or null. All of it has to be shown, and what cannot be
 * shown counts against it. That something is old, or that its label names a day that is over, is no part of it.
 */
export function notByItself(journal: JournalFile): string | null {
  const { header, entries, last } = journal;
  if (last === null) return "its journal is of the earlier kind, in which a line can be lost without a trace";
  if (entries.handed !== null) return `it was handed over to ${entries.handed}`;
  // Its own word that it asks for nothing more is enough for somebody who reads a plan. Here its process has to be gone.
  return notOfHere(journal) ?? goingOn(header.process, entries);
}

const isSilent = (error: unknown): boolean => {
  const said: Outcome = outcomeOf(error);
  return error instanceof TookTooLong || (error instanceof CallFailed && said !== "refused") || (!(error instanceof CallFailed) && (error as { failure?: { class?: string } }).failure?.class === "unavailable");
};
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 500);

/**
 * Goes once through the runs of this computer that ended without seeing everything removed, and removes what is left of them, if
 * it is told to. It needs nothing of the process that was killed: only its journal, and the word of this computer that it is gone.
 *
 * What it removes is what `recover` would, by the same plan. The plan is made, and made once more when the journal is claimed, and
 * is carried out only when both are the same and this one still holds its lease. It takes no thing that the journal does not know,
 * and none of two that have one name. Whatever it cannot show it leaves, and says so.
 *
 * One at a time does this on this computer. Each run has a time of its own, so one that hangs does not cost the others theirs, and
 * comes later and later after each failure. A cluster that does not answer is left alone for a while, and that is remembered.
 */
export async function reap(options: ReapOptions): Promise<Reaped> {
  const { open, journals, copies = null, apiSha256: api, turns, holder, remove = false, most = 5, attemptMs = 120_000, waitMs = 60_000, settleMs, callMs = 30_000, retryMs = 10_000, signal, now = Date.now } = options;
  // Long enough for every run of this look, or the lease would be over in the middle of one. It is renewed before each.
  const leaseMs = attemptMs * 2 + waitMs + 60_000;
  const lease = turns.leases.take(`reap ${api}`, holder, leaseMs);
  if (lease === null) throw new AlreadyReaping("another process is doing this for this cluster now. Nothing was asked, and nothing was removed");
  const at = new Date(now()).toISOString();
  const { all, unreadable: found } = heldAgainst(journals, copies);
  const unreadable = [...found];
  const here = all.filter(({ header }) => header.apiSha256 === api);
  const nothing = (why: string): Reaped => {
    const rest = turns.rest(api);
    return { at, removing: remove, unknown: { why, restUntil: rest === null ? null : new Date(rest.until).toISOString() }, runs: [], going: here.filter(isGoing).length, overdue: [], strange: 0, unreadable };
  };
  let opened: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const rest = turns.rest(api);
    if (rest !== null) return nothing(`the cluster was not asked, since it gave no answer before: ${rest.said}`);
    let things;
    try {
      opened = await open();
      things = await labelledOn(opened.client, RUN_LABEL, new Calls({ callMs, retryMs, budgetMs: attemptMs, signal }));
    } catch (error) {
      if (signal?.aborted === true) throw error;
      turns.silent(lease, api, messageOf(error));
      return nothing(messageOf(error));
    }
    turns.answered(lease, api);
    const { client } = opened;

    const standings = things.map((thing) => ({ thing, standing: standingOf(thing, here, things) }));
    // One that is closed is looked at only when something with its mark is there. There are more of these with every run.
    const concerned = here.filter(({ header, entries }) => !entries.closed || things.some(({ owner }) => owner === header.owner));
    const [going, over] = [concerned.filter(isGoing), concerned.filter((journal) => !isGoing(journal))];
    const runs: Reaping[] = [];
    const say = (run: string, fate: Fate, why: string | null, more: Partial<Reaping> = {}) => void runs.push({ run, fate, why, plan: null, removed: [], left: [], nextAt: null, ...more });
    const turnOf = ({ header: { run } }: JournalFile) => turns.of(api, run);

    const able: JournalFile[] = [];
    for (const journal of over) {
      const why = notByItself(journal) ?? withoutItsCopy(journal, copies);
      if (why === null) able.push(journal);
      else say(journal.header.run, "for-somebody", why);
    }
    // Whoever has waited longest comes first, so that one that always fails keeps nobody from their turn.
    able.sort((one, other) => turnOf(one).nextAt - turnOf(other).nextAt || (one.header.run < other.header.run ? -1 : 1));
    let looked = 0;
    for (const journal of able) {
      const { path, header: { run } } = journal;
      const turn = turnOf(journal);
      const silent = turns.rest(api);
      if (signal?.aborted === true || silent !== null || looked >= most || (remove && turn.nextAt > now())) {
        const why = signal?.aborted === true ? "this was told to stop" : silent !== null ? "the cluster gives no answers now" : looked >= most ? `${most} were looked at before it` : turn.said;
        say(run, "later", why, { nextAt: new Date(Math.max(turn.nextAt, silent?.until ?? 0, now())).toISOString() });
        continue;
      }
      looked++;
      const again = (failures: number, waitFor: number, said: string): string => {
        if (remove) turns.after(lease, api, run, { failures, waitMs: waitFor, said });
        return new Date(now() + waitFor).toISOString();
      };
      const failed = (why: string, more: Partial<Reaping> = {}) => say(run, "not-finished", why, { ...more, nextAt: again(turn.failures + 1, pauseAfter(turn.failures + 1), why) });
      let shown: Reaping["plan"] = null;
      try {
        turns.leases.renew(lease, leaseMs);
        const plan = await planFor(readJournal(path), client, { budgetMs: attemptMs });
        shown = { remove: plan.remove, unseen: plan.unseen, stays: plan.stays };
        const undecided = plan.stays.length === 0 ? null : `${plan.stays.length} with its label cannot be told to be of it, and stay`;
        const nothingToDo = plan.remove.length === 0 && journal.entries.closed;
        if (plan.remove.length > MOST_THINGS) {
          say(run, "for-somebody", `its plan names ${plan.remove.length} things, and at most ${MOST_THINGS} are removed without somebody who has read it`, { plan: shown });
        } else if (nothingToDo) {
          if (undecided !== null) say(run, "for-somebody", undecided, { plan: shown });
        } else if (!remove) {
          say(run, plan.remove.length > 0 ? "would-be-removed" : plan.unseen.length > 0 ? "still-awaited" : undecided !== null ? "for-somebody" : "would-be-removed", undecided, { plan: shown });
        } else {
          const stillMine = () => {
            signal?.throwIfAborted();
            turns.leases.renew(lease, leaseMs);
            const why = notByItself(readJournal(path)) ?? withoutItsCopy(readJournal(path), copies);
            if (why !== null) throw new Error(`${why}. Nothing was removed`);
          };
          const done = await carryOut({ path, client, apiSha256: api, digest: digestOfPlan(plan), stillMine, budgetMs: attemptMs, waitMs, ...(copies === null ? {} : { bringUp: (at: string) => bringUp(at, copies) }), ...(settleMs === undefined ? {} : { settleMs }) });
          const { removed, left } = done;
          if (done.uncopied !== null) unreadable.push({ name: `the copy of ${run}`, why: done.uncopied });
          if (left.length > 0) failed(`${left.length} of it could not be seen to be gone`, { plan: shown, removed, left });
          else if (!done.closed) say(run, "still-awaited", undecided, { plan: shown, removed, nextAt: again(0, LONGEST_MS, "something had no answer, and is looked for once an hour") });
          else {
            turns.over(lease, api, run);
            say(run, undecided === null ? "finished" : "for-somebody", undecided, { plan: shown, removed });
          }
        }
        turns.answered(lease, api);
      } catch (error) {
        if (isSilent(error)) turns.silent(lease, api, messageOf(error));
        // Whatever was removed before that, the journal does not say so, and the next turn asks for each by its id.
        failed(messageOf(error), { plan: shown });
      }
    }
    return {
      at, removing: remove, unknown: null, runs, unreadable,
      going: going.length,
      overdue: things.flatMap(({ run, id, expires }) => (typeof expires === "string" && !(Date.parse(expires) >= now()) ? [{ run, id, expires }] : [])),
      strange: standings.filter(({ standing }) => standing === "unknown-run" || standing === "without-mark" || standing === "not-in-journal" || standing === "disputed").length,
    };
  } finally {
    await opened?.close().catch(() => {});
    turns.leases.release(lease);
  }
}

/** Whether somebody still has something to do, or this has. A run that is going on is neither. */
export const isClean = ({ unknown, runs, overdue, strange, unreadable }: Reaped): boolean => unknown === null && runs.every(({ fate }) => fate === "finished") && overdue.length + strange + unreadable.length === 0;

const SAYS: Readonly<Record<Fate, string>> = {
  finished: "FINISHED      all of it is gone. The cluster was asked for each thing by its id",
  "would-be-removed": "WOULD GO      nothing was removed, since that takes --remove",
  "still-awaited": "STILL OPEN    something had no answer and is not there. It may still come",
  "not-finished": "NOT FINISHED",
  later: "LATER",
  "for-somebody": "FOR SOMEBODY  nothing of it is removed by itself",
};

export function formatReaped(reaped: Reaped): string {
  const { at, removing, unknown, runs, going, overdue, strange, unreadable } = reaped;
  if (unknown !== null) {
    return asLines([
      `Looked at  ${at}`,
      `NOT KNOWN  ${unknown.why}`,
      ...(unknown.restUntil === null ? [] : [`The cluster is left alone until ${unknown.restUntil}`]),
      "Nothing was removed, and every journal is as it was.",
      ...unreadable.map(({ name, why }) => `UNREADABLE  ${name}: ${why}`),
    ]);
  }
  return asLines([
    `Looked at  ${at}`,
    ...runs.flatMap(({ run, fate, why, plan, removed, left, nextAt }) => [
      `${run}  ${SAYS[fate]}${why === null ? "" : `: ${why}`}${nextAt === null ? "" : `. Next: ${nextAt}`}`,
      ...(fate === "would-be-removed" ? plan!.remove.map(({ kind, id, name, late }) => `  ${kind.padEnd(7)}  ${id}  ${name}${late === true ? "  came late" : ""}`) : []),
      ...removed.map((id) => `  removed  ${id}`),
      ...left.map(({ id, why: said }) => `  LEFT     ${id}: ${said}`),
      ...(plan === null || fate === "finished" ? [] : [...plan.unseen.map(({ kind, name, askedAt }) => `  ${kind.padEnd(7)}  ${name}  asked for at ${askedAt}, without an answer`), ...plan.stays.map(({ kind, id, name, why: said }) => `  STAYS    ${kind} ${id} ${name}: ${said}`)]),
    ]),
    ...(going === 0 ? [] : [`${going} ${going === 1 ? "run is" : "runs are"} going on, or may be. Nothing of theirs is touched`]),
    ...overdue.map(({ run, id, expires }) => `OVERDUE    ${id} of ${run} since ${expires}. That alone removes nothing`),
    ...(strange === 0 ? [] : [`${strange} on the cluster with the label of a run cannot be told to be of a run of this computer. Each is named by: node src/cli.ts reconcile`]),
    ...unreadable.map(({ name, why }) => `UNREADABLE ${name}: ${why}. Whatever it is about is not known here`),
    isClean(reaped) ? "Nothing is left of a run that is over" : removing ? "What is named here as open, later, left or for somebody is still there, or may be" : "Nothing was removed. To let this remove what would go: node src/cli.ts reap --remove",
  ]);
}
