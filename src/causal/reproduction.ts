import { describeFailure } from "./diagnosis.ts";
import { continuityLine, type DiagnosisReport } from "./report.ts";
import { asLines } from "../core/visible.ts";

/** Agreeing replays behind each of the two answers a reproduction gives. */
const TIMES = 2;
/** The captured state alone, and the full trace. With this budget a diagnosis ends right after them. */
export const REPRODUCTION_REPLAYS = 2 * TIMES;

/**
 * Whether a diagnosis that was cut short after its first two questions answered both: the captured state is clean, and the
 * recording gives the declared failure from it, every time. It says nothing about which events that takes.
 */
export function isReproduced({ body }: DiagnosisReport): boolean {
  const { search, isolation, cleanedUp, outcome, problems } = body;
  const onlyCutShort = outcome === "diagnosed" || (search?.stopped?.by === "budget" && problems.length === 1);
  return search?.confirmed === true && onlyCutShort && isolation?.sourceUnchanged === true && isolation.bystanderUnchanged && cleanedUp;
}

export function formatReproduction(report: DiagnosisReport): string {
  const { body, evidence, digest } = report;
  const { search, captured, isolation, trace } = body;
  const said = (purpose: string) => evidence.counterfactuals.filter((each) => each.purpose === purpose).map(({ verdict, reason }) => (reason === null ? verdict : `${verdict} (${reason})`)).join(", ") || "not reached";
  const state = (unchanged: boolean | undefined) => (unchanged === undefined ? "not looked at" : unchanged ? "unchanged" : "CHANGED");
  return asLines([
    "RewindLens reproduction",
    `Provider     ${body.provider.label}`,
    `Incident     ${trace.title} (synthetic)`,
    `Failure      ${describeFailure(trace.failure)}`,
    `Captured     ${captured === null ? "never" : `with ${captured.suspended.map((task) => `"${task}"`).join(" and ")} suspended, ${captured.checks.filter(({ pass }) => pass).length} of ${captured.checks.length} checks passed`}`,
    `Alone        ${said("baseline")}`,
    `Full trace   ${said("confirm")}`,
    `Isolation    source ${state(isolation?.sourceUnchanged)}, untouched branch ${state(isolation?.bystanderUnchanged)}`,
    ...continuityLine(report),
    `Cleanup      ${evidence.cleanup.removed.length} removed, ${evidence.cleanup.left.length} left`,
    `Outcome      ${isReproduced(report) ? "REPRODUCED" : "NOT REPRODUCED"}${body.provider.live ? "" : ", not live"}. Which events it takes was not asked`,
    ...body.problems.filter((problem) => search?.stopped?.by !== "budget" || !problem.includes(search.stopped.why)).map((problem) => `  - ${problem}`),
    `Digest       ${digest}`,
  ]);
}
