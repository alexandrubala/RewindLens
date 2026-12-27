import { digestOf } from "../core/canonical.ts";
import { asLines } from "../core/visible.ts";
import { signerOf, type RunInfo } from "../experiment/report.ts";
import { recount } from "./recount.ts";
import { describeFailure, titleOf, type Counterfactual, type DiagnosisBody, type DiagnosisEvidence } from "./diagnosis.ts";
import type { RehearsalResult } from "./rehearsal.ts";

export interface DiagnosisReport {
  readonly run: RunInfo;
  /**
   * SHA-256 of the canonical JSON of `body`, which holds what was concluded. The same code, trace and settings on the
   * same provider give the same one, at any concurrency, also when the budget of replays runs out. Not when the time does:
   * how far a search gets by then depends on the computer. It finds a changed file; it is no signature.
   */
  readonly digest: string;
  readonly body: DiagnosisBody;
  /** Covers `run` and `evidence`, which differ each time, together with `digest`. */
  readonly evidenceDigest: string;
  readonly evidence: DiagnosisEvidence;
}

export function sealDiagnosis(run: RunInfo, body: DiagnosisBody, evidence: DiagnosisEvidence): DiagnosisReport {
  const digest = digestOf(body);
  return { run, digest, body, evidenceDigest: digestOf({ digest, run, evidence }), evidence };
}

export function isIntact({ run, digest, body, evidenceDigest, evidence }: DiagnosisReport): boolean {
  return digestOf(body) === digest && digestOf({ digest, run, evidence }) === evidenceDigest;
}

const FORKS = {
  memory: "the captured process itself, going on from its memory",
  rebuilt: "new processes led to the same state again. This shows nothing about capturing memory",
} as const;

/** How many forks showed all of the source's processes, connections and transactions. Null when the application has none to show. */
export function carriedOn({ body, evidence }: DiagnosisReport): { readonly marks: number; readonly forks: number; readonly same: number } | null {
  if (evidence.sourceContinuity === undefined) return null;
  const source = digestOf(evidence.sourceContinuity);
  const forks = evidence.counterfactuals.filter(({ startedAsCaptured }) => startedAsCaptured);
  return { marks: body.captured?.continuity?.length ?? 0, forks: forks.length, same: forks.filter(({ continuity }) => continuity === source).length };
}

export function formatDiagnosis(report: DiagnosisReport): string {
  const { run, body, digest, evidence } = report;
  const { trace, search } = body;
  const out = [
    "RewindLens",
    `Provider     ${body.provider.label}`,
    `Forks        ${FORKS[body.forks]}`,
    ...(run.live === undefined ? [] : [`Memory       shown by smoke test ${run.live.memoryProof.runId}, on build ${run.live.build}${signerOf(run.live.memoryProof)}`]),
    `Incident     ${titleOf(body)}`,
    `Failure      ${describeFailure(trace.failure)}`,
    `Captured     ${body.captured === null ? "never" : `with ${body.captured.suspended.map((task) => `"${task}"`).join(" and ")} suspended`}`,
    "",
    `Full trace   ${trace.events.length} events, ${search?.confirmed ? `gave the failure ${body.settings.confirmRuns} times out of ${body.settings.confirmRuns}` : "was not confirmed"}`,
  ];
  if (search?.witness != null) {
    const { witness } = search;
    out.push(`Witness      ${plural(witness.length, "event")}. ${claimOf(body)}`);
    for (const id of witness) {
      const event = trace.events.find((each) => each.id === id)!;
      const args = Object.values(event.args).join(" ");
      const notes = body.timeline?.find((step) => step.id === id)?.notes.join("; ") ?? "";
      out.push(`  ${id}  ${`${event.action} ${args}`.trimEnd()}`, ...(notes === "" ? [] : [`       ${notes}`]));
    }
    out.push(`Not needed   ${trace.events.filter(({ id }) => !witness.includes(id)).map(({ id }) => id).join(" ") || "nothing"}`);
    if (search.oneMinimal.deletions.length > 0) out.push("", "Leaving out one, and what depends on it");
    for (const { removed, verdict, runs, reason } of search.oneMinimal.deletions) {
      out.push(`  without ${removed.join(" ")}: ${verdict}, ${plural(runs, "replay")}${reason === null ? "" : `. ${reason}`}`);
    }
  }
  out.push(...confidenceLines(report));
  if (body.reset !== null) {
    const { strict, lenient, recorded } = body.reset;
    out.push("", `Fresh start  ${strict.verdict}${strict.reason === null ? "" : `. ${strict.reason}`}`);
    if (lenient.skipped.length > 0) out.push(`             ${lenient.verdict}, when ${lenient.skipped.join(" ")} is left out there`);
    out.push(`             ${recorded.verdict}, with the whole recording${recorded.skipped.length === 0 ? "" : ` but ${recorded.skipped.join(" ")}, which cannot happen there`}`);
  }
  if (body.isolation !== null) {
    const { sourceUnchanged, bystanderUnchanged } = body.isolation;
    out.push(`Isolation    source ${sourceUnchanged ? "unchanged" : "CHANGED"}, untouched branch ${bystanderUnchanged ? "unchanged" : "CHANGED"}`);
  }
  out.push(...continuityLine(report));
  if (body.interventions.length > 0) {
    const width = Math.max(...body.interventions.map(({ id }) => id.length));
    const cell = ({ pass, error }: RehearsalResult) => (error !== null ? "error" : pass ? "pass" : "FAIL").padEnd(8);
    out.push("", `${"Interventions [fixture]".padEnd(width + 2)}  witness  recorded ordinary clean test`);
    for (const each of body.interventions) {
      out.push(`  ${each.id.padEnd(width)}  ${cell(each.witness)} ${cell(each.recorded)} ${cell(each.ordinary)} ${cell(each.cleanRoom)}  ${each.verdict.toUpperCase()}`);
    }
    if (body.settings.confidence === "strict") out.push(`  Each pass or FAIL is ${body.settings.confirmRuns} replays that agreed. One that has none is an error, and leaves its repair without a verdict`);
  }
  out.push(
    "",
    `Replays      ${evidence.counterfactuals.length}, at most ${plural(evidence.mostBranchesAtOnce, "branch", "branches")} at once besides the source and the untouched one`,
    `Cleanup      ${evidence.cleanup.removed.length} removed, ${evidence.cleanup.left.length} left`,
    `Outcome      ${body.outcome.toUpperCase()}${body.provider.live ? "" : ", not live"}`,
    ...body.problems.map((problem) => `  - ${problem}`),
    `Digest       ${digest}`,
  );
  return asLines(out);
}

export function continuityLine(report: DiagnosisReport): string[] {
  const carried = carriedOn(report);
  if (carried === null) return [];
  if (report.body.forks === "rebuilt") return [`Continuity   not shown: a rebuilt fork has processes, connections and transactions of its own`];
  return [`Continuity   ${carried.same} of ${plural(carried.forks, "fork")} began with all ${carried.marks} marks of the source's processes, connections and open transaction`];
}

/** What the claim about shorter traces rests on, length by length. Nothing for a report from before that was confirmed. */
function confidenceLines(report: DiagnosisReport): string[] {
  const { search, settings } = report.body;
  const exact = search?.exact ?? null;
  if (settings.confidence !== "strict" || exact?.lengths === undefined) return [];
  const { answers, rehearsals } = recount(report);
  const missing = exact.missing ?? [];
  return [
    "",
    `Confidence   strict: ${settings.confirmRuns} agreeing replays behind every claim, each on a fork of its own`,
    ...exact.lengths.map(({ events, admissible, ruledOut }) => `  ${plural(events, "event").padEnd(9)}  ${ruledOut} of ${admissible} ruled out`),
    ...missing.slice(0, MOST_SHOWN).map((why) => `  NO ANSWER  ${why}`),
    ...(missing.length > MOST_SHOWN ? [`  NO ANSWER  and ${missing.length - MOST_SHOWN} more, which are in the report`] : []),
    `  ${plural(answers.replays, "replay")} with an answer, on ${plural(answers.branches, "fork")}, of ${plural(answers.selections, "different selection")}`,
    `  ${rehearsals!.shown} of ${plural(rehearsals!.asked, "rehearsal")} confirmed as well, by ${plural(rehearsals!.replays, "replay")}: the repairs, the same without one, and the fresh starts`,
  ];
}
const MOST_SHOWN = 5;

function claimOf({ claim, search, settings }: DiagnosisBody): string {
  const exact = search?.exact ?? null;
  const shorter = exact?.lengths?.reduce((sum, { admissible }) => sum + admissible, 0);
  const upTo =
    exact === null
      ? "Shorter ones were not ruled out, see --exact"
      : exact.globalMinimum
        ? shorter === undefined
          ? `all ${exact.evaluated} shorter ones that can happen were replayed, each at least once`
          : `all ${shorter} shorter ones that can happen were ruled out, each by ${settings.confirmRuns} replays that agreed`
        : `shorter ones were ruled out up to ${plural(Math.max(exact.exhaustedThrough, 0), "event")} only`;
  if (claim === "global-minimum") return `No shorter part of this trace gives the failure: ${upTo}`;
  if (claim === "1-minimal") return `Every single event in it is needed, each shown ${settings.confirmRuns} times. ${capital(upTo)}`;
  return "It gives the failure, and that every event in it is needed was NOT shown";
}

/** Every replay as a table to read. */
export function counterfactualTable({ run, body, evidence }: DiagnosisReport): string {
  const cell = (value: unknown) => String(value ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");
  const ms = (value: number | null) => (value === null ? "-" : value.toFixed(0));
  const row = (each: Counterfactual) =>
    [
      each.run,
      // Which repair, and which of its tests. Only a strict report says it.
      each.rehearsal === undefined ? each.purpose : `${each.purpose}: ${each.rehearsal.repair === null ? "" : `${each.rehearsal.repair}, `}${each.rehearsal.test}`,
      each.removed.join(" ") || "nothing",
      each.reason === null ? each.verdict : `${each.verdict}: ${each.reason}`,
      each.broken === null ? "not judged" : each.broken.map(describeFailure).join(", ") || "none",
      each.seed,
      [each.branch.id ?? each.branch.name, each.branch.disk].filter((id) => id !== null).join(" "),
      each.instance ?? "-",
      each.fingerprint?.slice(0, 12) ?? "-",
      `${ms(each.ms.fork)} + ${ms(each.ms.replay)} + ${ms(each.ms.release)}`,
      each.cleanup.left.length === 0 ? `${each.cleanup.removed.length} removed` : `LEFT: ${each.cleanup.left.map(({ id }) => id).join(" ")}`,
    ].map(cell);
  const head = ["Run", "Purpose", "Events left out", "Result", "Invariants broken", "Seed", "Branch", "Process instance", "Observation", "ms: fork + replay + removal", "Cleanup"];
  const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  return asLines([
    `# Counterfactuals of ${run.id}`,
    "",
    `Provider: ${body.provider.label}. Source process: ${evidence.sourceInstance ?? "none"}. Forks: ${FORKS[body.forks]}.`,
    "",
    line(head),
    line(head.map(() => "-")),
    ...evidence.counterfactuals.map((each) => line(row(each))),
    "",
  ]);
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
