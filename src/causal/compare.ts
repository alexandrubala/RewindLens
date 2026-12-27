import { canonicalJson } from "../core/canonical.ts";
import type { DiagnosisBody } from "./diagnosis.ts";
import type { DiagnosisReport } from "./report.ts";

export type Comparison =
  | { readonly result: "same" }
  /** One says what the other denies, or both came to an end of their own and it is not the same one. */
  | { readonly result: "different"; readonly in: readonly string[] }
  /** Nothing they say is at odds, and one of them did not get as far for a reason that is not in the trace, such as the time. */
  | { readonly result: "not-comparable"; readonly why: readonly string[]; readonly in: readonly string[] };

type Report = Pick<DiagnosisReport, "digest" | "body" | "evidence">;

/**
 * Whether a second run came to the same conclusions. Only an equal digest says yes. When there is none, a run that was cut
 * short by the clock, and not by what it found, is no evidence of a difference. So it is asked what both of them do say.
 */
export function compareDiagnoses(old: Report, now: Report): Comparison {
  if (now.digest === old.digest) return { result: "same" };
  const fields = Object.keys({ ...old.body, ...now.body }).filter((key) => !same(old.body[key as keyof DiagnosisBody], now.body[key as keyof DiagnosisBody]));
  const contradictions = contradictionsOf(old.body, now.body);
  if (contradictions.length > 0) return { result: "different", in: [...contradictions] };
  const why = [...cutShort("the report", old), ...cutShort("the new run", now)];
  return why.length === 0 ? { result: "different", in: fields } : { result: "not-comparable", why, in: fields };
}

const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);

/** Why a run ended where it did, when the same run could have ended elsewhere on another day or another computer. */
function cutShort(which: string, { body, evidence }: Report): string[] {
  const stopped = body.search?.stopped ?? null;
  const lost = evidence.counterfactuals.filter(({ verdict }) => verdict === "inconclusive").length;
  return [
    ...(body.search === null ? [`${which} did not get as far as a search`] : []),
    // During the search, or in what comes after it.
    ...(stopped?.by === "time" || body.problems.some((problem) => /^the time limit of \d+ ms is used up$/.test(problem)) ? [`${which} ran out of time`] : []),
    ...(stopped?.by === "cancelled" ? [`${which} was cancelled`] : []),
    // Before the budget was charged in the order of the trace, the place where it ran out depended on `--parallel`.
    ...(stopped?.by === "budget" && evidence.charged === undefined ? [`${which} is from before budgets ended a search at the same place at any --parallel, and its budget ran out`] : []),
    ...(lost > 0 ? [`${which} has ${lost} ${lost === 1 ? "replay" : "replays"} without an answer`] : []),
  ];
}

/** What both of them answered, and answered differently. What only one of them got to is not in here. */
function contradictionsOf(a: DiagnosisBody, b: DiagnosisBody): string[] {
  const found = new Set<string>();
  const hold = (what: string, x: unknown, y: unknown) => {
    if (x != null && y != null && !same(x, y)) found.add(what);
  };
  for (const key of ["schema", "provider", "forks", "incident", "trace", "settings", "captured", "isolation"] as const) hold(key, a[key], b[key]);
  if (a.search !== null && b.search !== null) {
    const [x, y] = [a.search, b.search];
    const answered = (verdict: string | null | undefined) => (verdict === "inconclusive" ? null : verdict);
    hold("search.fullTrace", answered(x.fullTrace), answered(y.fullTrace));
    // The way down from the full trace is the same for both, and one of them went further.
    const steps = Math.min(x.reductions.length, y.reductions.length);
    hold("search.reductions", x.reductions.slice(0, steps), y.reductions.slice(0, steps));
    if (x.reductions.length === y.reductions.length) hold("search.witness", x.witness, y.witness);
    for (const deletion of x.oneMinimal.deletions) {
      const other = y.oneMinimal.deletions.find(({ kept }) => same(kept, deletion.kept));
      hold("search.oneMinimal", answered(deletion.verdict), answered(other?.verdict));
    }
    if (same(x.witness, y.witness)) {
      hold("timeline", a.timeline, b.timeline);
      for (const each of ["strict", "lenient", "recorded"] as const) hold("reset", answered(a.reset?.[each].verdict), answered(b.reset?.[each].verdict));
      for (const tried of a.interventions) hold("interventions", answered(tried.verdict), answered(b.interventions.find(({ id }) => id === tried.id)?.verdict));
    }
  }
  return [...found];
}
