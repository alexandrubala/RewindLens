import { canonicalJson } from "../core/canonical.ts";
import { UsageError } from "../core/usage-error.ts";
import { CONTROLS, disagreement, FRESH_STARTS, repairVerdict, tellsApart, TESTS, type FreshStart, type RehearsalResult, type Test } from "./rehearsal.ts";
import { CONFIRMATIONS, MOST_EVENTS_EXACT } from "./search.ts";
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
  /**
   * The rehearsals of the repairs, without a repair and on a fresh start: how many there were, how many of them enough agreeing
   * replays show, and all of their replays with an answer. Null for a report from before they were confirmed.
   */
  readonly rehearsals: { readonly asked: number; readonly shown: number; readonly replays: number } | null;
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
  const rehearsals = settings.confidence === "strict" ? rehearsalsOf({ body, evidence }, witness, hold) : null;
  if (witness === null) return { needed, shorter: { possible: 0, ruledOut: 0, replays: 0 }, ...counted, rehearsals, unfounded };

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
  return { needed, shorter, ...counted, rehearsals, unfounded };
}

/**
 * Makes every verdict of a strict report on a repair again, from the replays alone. An answer of a rehearsal needs as many of them as
 * any other claim: on branches that nothing else ran on, from the right beginning, with the right events, and alike in all they show.
 * A rehearsal that says it has no answer claims nothing, and then its repair may not have a verdict either.
 */
function rehearsalsOf({ body, evidence }: Pick<DiagnosisReport, "body" | "evidence">, witness: readonly string[] | null, hold: (what: string, holds: boolean) => void): NonNullable<Recount["rehearsals"]> {
  const { interventions, unrepaired, reset, settings, trace } = body;
  const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
  const answered = evidence.counterfactuals.filter(({ verdict }) => verdict !== "inconclusive");
  const branches = answered.map(({ branch }) => branch.id);
  hold(`strict is at least ${CONFIRMATIONS.least} agreeing replays`, Number.isInteger(settings.confirmRuns) && settings.confirmRuns >= CONFIRMATIONS.least);
  hold("every replay with an answer had a branch of its own", !branches.includes(null) && new Set(branches).size === branches.length);

  const rows = evidence.counterfactuals.filter(({ purpose }) => !SEARCHES.includes(purpose));
  const counted = new Set<Counterfactual>();
  const all = trace.events.map(({ id }) => id);
  const keptBy = (purpose: Counterfactual["purpose"], repair: string | null, test: Test | FreshStart) => rows.filter((row) => row.purpose === purpose && row.rehearsal?.repair === repair && row.rehearsal.test === test);
  /** With a repair the same is played as without one. What that is, stands only in the replays. */
  const eventsOf = (test: Test | FreshStart) => (test === "recorded" ? all : test === "ordinary" || test === "cleanRoom" ? (keptBy("control", null, test)[0]?.kept ?? null) : witness);
  let [asked, shown, replays] = [0, 0, 0];

  /** What the replays of one rehearsal show together, or null. */
  const shownBy = (purpose: Counterfactual["purpose"], repair: string | null, test: Test | FreshStart) => {
    const mine = keptBy(purpose, repair, test);
    for (const row of mine) counted.add(row);
    asked++;
    replays += mine.filter(({ verdict }) => verdict !== "inconclusive").length;
    const [first] = mine;
    if (first === undefined || mine.length < settings.confirmRuns) return null;
    const judged = purpose !== "reset";
    const events = eventsOf(test);
    const each = mine.map(({ verdict, fingerprint, reason, rehearsal }) => ({ attempt: { verdict, fingerprint, reason }, failedChecks: rehearsal!.failedChecks, skipped: rehearsal!.skipped }));
    const whole = mine.every(({ verdict, fingerprint, kept, startedAsCaptured, rehearsal }, index) =>
      verdict !== "inconclusive" && fingerprint !== null && events !== null && same(kept, events) && startedAsCaptured === (judged && test !== "cleanRoom") &&
      rehearsal!.skipped !== null && (rehearsal!.failedChecks !== null) === judged && (rehearsal!.failedChecks ?? []).every(({ pass }) => !pass) &&
      // Of the witness it is asked whether the books are right, and that is what a clean replay is.
      (!judged || test !== "witness" || (rehearsal!.failedChecks!.length === 0) === (verdict === "clean")) &&
      disagreement(each[0]!, each[index]!) === null);
    if (!whole) return null;
    shown++;
    return { verdict: first.verdict, reason: first.reason, failedChecks: first.rehearsal!.failedChecks ?? [], skipped: first.rehearsal!.skipped!, runs: mine.length };
  };
  /** Whether a result says just what its replays do, or that there is no answer. */
  const follows = (purpose: Counterfactual["purpose"], repair: string | null, test: Test, result: RehearsalResult): boolean => {
    const found = shownBy(purpose, repair, test);
    if (result.error !== null) return !result.pass && !result.reproduces;
    return found !== null && result.pass === (found.failedChecks.length === 0) && result.reproduces === (found.verdict === "reproduces") && same(result.failedChecks, found.failedChecks) && same(result.skipped, found.skipped) && result.runs === found.runs;
  };

  if (reset !== null) {
    for (const test of FRESH_STARTS) {
      const { verdict, reason, runs, ...rest } = reset[test];
      const found = shownBy("reset", null, test);
      const skipped = "skipped" in rest ? rest.skipped : null;
      hold(`on a fresh start: ${verdict}`, verdict === "inconclusive" || (found !== null && verdict === found.verdict && reason === found.reason && runs === found.runs && (skipped === null || same(skipped, found.skipped))));
    }
  }
  if (unrepaired !== null) {
    for (const test of CONTROLS) hold(`without a repair, ${NAMES[test]}`, follows("control", null, test, unrepaired[test]));
    hold("the rehearsals tell the unrepaired application from a repaired one", unrepaired.sound === tellsApart(unrepaired, true));
  }
  if (interventions.length > 0) hold("a repair is judged only after the rehearsals failed without one", unrepaired?.sound === true && witness !== null);
  hold("each repair stands there once", new Set(interventions.map(({ id }) => id)).size === interventions.length);
  for (const tried of interventions) {
    const founded = TESTS.map((test) => follows("intervention", tried.id, test, tried[test])).every(Boolean);
    hold(`the repair ${tried.id}: ${tried.verdict}`, founded && tried.verdict === repairVerdict(tried));
  }
  if (body.outcome === "diagnosed") hold("every repair has a verdict", unrepaired?.sound === true && interventions.every(({ verdict }) => verdict !== "inconclusive"));
  // One that contradicts the others could be hidden under a name that nobody asks for. A run that ended early can have replays of something that it says nothing about.
  const untold = { reset: reset === null, control: unrepaired === null, intervention: interventions.length === 0 } as Readonly<Partial<Record<Counterfactual["purpose"], boolean>>>;
  hold("every rehearsal says what it was of", rows.every((row) => counted.has(row) || (row.rehearsal !== undefined && untold[row.purpose] === true && body.outcome !== "diagnosed")));
  return { asked, shown, replays };
}
const NAMES: Readonly<Record<Test, string>> = { witness: "the witness", recorded: "the whole recording", ordinary: "ordinary business", cleanRoom: "the test on a fresh start" };
