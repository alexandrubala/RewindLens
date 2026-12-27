import { UsageError } from "../core/usage-error.ts";
import { MOST_EVENTS_EXACT } from "./search.ts";
import { Dependencies } from "./trace.ts";
import type { Counterfactual } from "./diagnosis.ts";
import type { DiagnosisReport } from "./report.ts";

/** Replays of the unrepaired program from the captured moment on. What starts anew or tries a repair is no part of a search. */
const SEARCHES: readonly Counterfactual["purpose"][] = ["baseline", "confirm", "reduce", "recheck", "exact"];

export interface Recount {
  /** Agreeing replays that each of these needs in this report: 1 for the shorter traces of one from before they were confirmed. */
  readonly needed: { readonly claim: number; readonly shorter: number };
  /** Traces shorter than the witness that can happen, how many of them their replays rule out, and by how many replays in all. */
  readonly shorter: { readonly possible: number; readonly ruledOut: number; readonly replays: number };
  /** Replays that gave an answer, and the branches and selections they were of. Equal numbers of the first two: no branch was used twice. */
  readonly answers: { readonly replays: number; readonly branches: number; readonly selections: number };
  /** What the report claims and its own replays do not show. */
  readonly unfounded: readonly string[];
}

/**
 * Counts a claim again from the replays in the report, and by nothing that the report says about them. It runs nothing, so it
 * works for a report from a cluster as well. That the replays are real, it cannot tell: they are what the file says.
 */
export function recount({ body, evidence }: Pick<DiagnosisReport, "body" | "evidence">): Recount {
  const { trace, search, settings, claim } = body;
  // Counting what is shorter takes twice as long with every event. The search never went further than this, whatever a file says.
  if (settings.exact && trace.events.length > MOST_EVENTS_EXACT) throw new UsageError(`an exact search takes at most ${MOST_EVENTS_EXACT} events, and this report says that it had ${trace.events.length}`);
  const needed = { claim: settings.confirmRuns, shorter: settings.confidence === "strict" ? settings.confirmRuns : 1 };
  const answered = new Map<string, Counterfactual[]>();
  const rows = evidence.counterfactuals.filter(({ purpose, verdict }) => SEARCHES.includes(purpose) && verdict !== "inconclusive");
  for (const row of rows) answered.set(row.kept.join(" "), [...(answered.get(row.kept.join(" ")) ?? []), row]);
  const branches = new Set(rows.map(({ branch }) => branch.id));
  const counted = { answers: { replays: rows.length, branches: branches.size, selections: answered.size } };

  /** The one verdict of these events, when enough replays gave it, each on a branch of its own that began as captured, and all of them observed the same. */
  const verdictOf = (kept: readonly string[], least: number): Counterfactual["verdict"] | null => {
    const same = answered.get(kept.join(" ")) ?? [];
    const [first] = same;
    if (first === undefined || first.fingerprint === null || same.length < least) return null;
    if (same.some(({ verdict, fingerprint, startedAsCaptured }) => verdict !== first.verdict || fingerprint !== first.fingerprint || startedAsCaptured !== true)) return null;
    return new Set(same.map(({ branch }) => branch.id ?? "")).size === same.length && first.branch.id !== null ? first.verdict : null;
  };

  const unfounded: string[] = [];
  const hold = (what: string, holds: boolean) => {
    if (!holds) unfounded.push(what);
  };
  const witness = search?.witness ?? null;
  if (witness === null) return { needed, shorter: { possible: 0, ruledOut: 0, replays: 0 }, ...counted, unfounded };

  const { events } = trace;
  const dependencies = new Dependencies(events);
  const idsOf = (selection: readonly number[]) => selection.map((index) => events[index]!.id);
  hold("the captured state alone is clean", verdictOf([], needed.claim) === "clean");
  hold("the full trace gives the failure", verdictOf(events.map(({ id }) => id), needed.claim) === "reproduces");
  if (claim === "1-minimal" || claim === "global-minimum") {
    const chosen = events.flatMap(({ id }, index) => (witness.includes(id) ? [index] : []));
    hold("the witness gives the failure", verdictOf(witness, needed.claim) === "reproduces");
    for (const event of chosen) {
      const verdict = verdictOf(idsOf(dependencies.without(chosen, [event])), needed.claim);
      hold(`without ${events[event]!.id} there is no failure`, verdict !== null && verdict !== "reproduces");
    }
  }
  const shorter = { possible: 0, ruledOut: 0, replays: 0 };
  if (settings.exact) {
    // An event joins only when all it depends on is in already, so whatever is reached here can happen, and nothing else is.
    const visit = (from: number, selection: readonly number[]): void => {
      if (selection.length >= witness.length) return;
      shorter.possible++;
      const verdict = verdictOf(idsOf(selection), needed.shorter);
      if (verdict !== null && verdict !== "reproduces") {
        shorter.ruledOut++;
        shorter.replays += answered.get(idsOf(selection).join(" "))!.length;
      }
      for (let next = from; next < events.length; next++) if (dependencies.admits([...selection, next])) visit(next + 1, [...selection, next]);
    };
    visit(0, []);
  }
  if (claim === "global-minimum") hold("no shorter trace gives the failure", settings.exact && shorter.possible > 0 && shorter.ruledOut === shorter.possible);
  return { needed, shorter, ...counted, unfounded };
}
