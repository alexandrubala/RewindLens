import type { Check, Scenario } from "./subject.ts";

export interface ScenarioResult {
  readonly id: string;
  readonly kind: Scenario["kind"];
  readonly title: string;
  /** `error`: the command crashed, ran out of time or gave no trustworthy output, so nothing was judged. */
  readonly outcome: "pass" | "fail" | "error";
  readonly checks: readonly Check[];
  readonly error?: string;
}

export type Verdict =
  /** The defect is gone and nothing else broke. */
  | "accepted"
  /** The defect is gone, and something that worked no longer does. */
  | "regression"
  /** The defect is still there. */
  | "not-fixed"
  /** The candidate could not be judged, through its own doing. */
  | "invalid"
  /** The infrastructure failed. Says nothing about the candidate. */
  | "error"
  | "not-run";

export interface Judgement {
  readonly verdict: Verdict;
  readonly reasons: string[];
}

export function judgeCandidate(results: readonly ScenarioResult[]): Judgement {
  const errors = results.filter((result) => result.outcome === "error");
  if (errors.length > 0) return { verdict: "invalid", reasons: errors.map((result) => `${result.id}: ${result.error}`) };
  const failed = results.filter((result) => result.outcome === "fail");
  const reasons = failed.map(explain);
  if (failed.some((result) => result.kind === "defect")) return { verdict: "not-fixed", reasons };
  if (failed.length > 0) return { verdict: "regression", reasons };
  return { verdict: "accepted", reasons: [] };
}

/** Why the unrepaired program is no fit baseline; empty when it is one. */
export function judgeControl(results: readonly ScenarioResult[]): string[] {
  const problems: string[] = [];
  for (const kind of ["defect", "regression"] as const) {
    if (!results.some((result) => result.kind === kind)) problems.push(`the oracle ran no ${kind} scenario`);
  }
  for (const result of results) {
    if (result.outcome === "error") problems.push(`control, ${result.id}: ${result.error}`);
    else if (result.kind === "defect" && result.outcome === "pass") {
      problems.push(`${result.id} passes without a repair, so the incident is not reproduced`);
    } else if (result.kind === "regression" && result.outcome === "fail") {
      problems.push(`the unrepaired program already fails a regression scenario. ${explain(result)}`);
    }
  }
  return problems;
}

function explain(result: ScenarioResult): string {
  const failed = result.checks.filter((check) => !check.pass);
  const details = failed.map((check) => `${check.id} was ${JSON.stringify(check.actual)}, expected ${JSON.stringify(check.expected)}`);
  return `${result.id}: ${details.join("; ")}`;
}
