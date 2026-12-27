import { canonicalJson, digestOf } from "../core/canonical.ts";
import { asLines } from "../core/visible.ts";
import { signerOf, type RunInfo } from "../experiment/report.ts";
import { describeFailure, titleOf } from "../causal/diagnosis.ts";
import type { BenchmarkBody, BenchmarkEvidence } from "./benchmark.ts";
import { STAGES, type Stage } from "./sample.ts";
import type { Distribution } from "./statistics.ts";
import { compare, summarize, type Summary } from "./summary.ts";

export interface Sealed<Body, Evidence> {
  readonly run: RunInfo;
  /** Covers `body`, which holds no times. The same code, trace and settings on the same provider give the same one. */
  readonly digest: string;
  readonly body: Body;
  /** Covers `run` and `evidence`, together with `digest`. */
  readonly evidenceDigest: string;
  readonly evidence: Evidence;
}
export type BenchmarkReport = Sealed<BenchmarkBody, BenchmarkEvidence>;

export function sealBenchmark<Body, Evidence>(run: RunInfo, body: Body, evidence: Evidence): Sealed<Body, Evidence> {
  const digest = digestOf(body);
  return { run, digest, body, evidenceDigest: digestOf({ digest, run, evidence }), evidence };
}

export function isIntactBenchmark({ run, digest, body, evidenceDigest, evidence }: Sealed<unknown, unknown>): boolean {
  return digestOf(body) === digest && digestOf({ digest, run, evidence }) === evidenceDigest;
}

/** Whether the figures follow from the raw samples beside them. A digest alone would not notice made-up ones. */
export function followsFromSamples({ body, evidence }: BenchmarkReport): boolean {
  const { samples, summary, comparison } = evidence;
  return canonicalJson({ summary, comparison }) === canonicalJson({ summary: summarize(samples), comparison: compare(samples, body) });
}

const LABELS = { total: "total", start: "start", warmUp: "warm-up", capture: "capture", fork: "fork", replay: "replay", release: "release", cleanup: "cleanup" } as const;

export function formatBenchmark({ run, body, digest, evidence }: BenchmarkReport): string {
  const { trace, settings, plans } = body;
  const out = [
    `RewindLens benchmark${body.provider.live ? "" : ", NOT LIVE"}`,
    `Provider     ${body.provider.label}`,
    ...(run.live === undefined ? [] : [`Memory       shown by smoke test ${run.live.memoryProof.runId}, on build ${run.live.build}${signerOf(run.live.memoryProof)}`]),
    `Incident     ${titleOf(body)}, ${describeFailure(trace.failure)}, seed ${trace.seed}`,
    `Arms         fork: warm up once, capture, fork for each replay. restart: start and warm up again for each replay`,
    `Samples      ${settings.pairs} pairs for each length, taking turns in going first, ${settings.parallel} replays at once`,
  ];
  out.push(...measurements(plans, evidence.summary));
  out.push("", `No median from fewer than ${settings.medianFrom} values, and no p95 from fewer than ${settings.p95From}`);
  out.push(equivalence(body, evidence));
  const { withheld, workloads } = evidence.comparison;
  if (withheld !== null) out.push(`Comparison   withheld: ${withheld}`);
  for (const each of workloads) {
    out.push(`Comparison   ${each.workload === null ? "" : `${each.workload}: `}restart took ${each.restartOverFork} times as long as fork by the medians, and fork was faster in ${each.pairsWonByFork} of ${each.pairs} pairs`);
  }
  if (workloads.length > 0) out.push("             Measured for this trace, on this cluster, at this time. It promises nothing for others");
  const removed = evidence.planning.removed + evidence.samples.flatMap((sample) => [...sample.cleanup.removed, ...sample.replays.flatMap((each) => each.cleanup.removed)]).length + evidence.cleanup.removed.length;
  out.push(
    `Cleanup      ${removed} removed, ${evidence.cleanup.left.length} left`,
    `Outcome      ${body.outcome.toUpperCase()}${body.provider.live ? "" : ", not live"}`,
    ...body.problems.map((problem) => `  - ${problem}`),
    `Digest       ${digest}`,
  );
  return asLines(out);
}

/** `inside` names an operation that is shown under the stage it is a part of. */
export function measurements(plans: BenchmarkBody["plans"], summary: readonly Summary[], inside: Partial<Record<Stage, readonly [operation: string, label: string]>> = {}): string[] {
  const out: string[] = [];
  const ms = (value: number | null) => (value === null ? "-" : value.toFixed(value < 100 ? 1 : 0)).padStart(8);
  const line = (name: string, { n, median, p95, min, max }: Distribution) => `  ${name.padEnd(18)}${String(n).padStart(5)} ${ms(median)} ${ms(p95)} ${ms(min)} ${ms(max)}`;
  for (const { workload, unit, selections } of plans) {
    out.push("", `${workload === null ? "The incident's own warm-up" : `Warm-up of ${workload} ${unit}`}, ${selections.length} selections in both arms`);
    const shown = summary.filter((each) => each.workload === workload);
    if (shown.length === 0) {
      out.push("  no pair was completed");
      continue;
    }
    out.push(`  ${"ms".padEnd(18)}${"n".padStart(5)} ${["median", "p95", "min", "max"].map((head) => head.padStart(8)).join(" ")}`);
    for (const { arm, total, stages, operations } of shown) {
      out.push(line(`${arm} total`, total));
      for (const stage of STAGES) {
        if (stages[stage] === undefined) continue;
        out.push(line(`  ${LABELS[stage]}`, stages[stage]));
        const [operation, label] = inside[stage] ?? [];
        if (operation !== undefined && operations[operation] !== undefined) out.push(line(`    ${label}`, operations[operation]));
      }
    }
  }
  return out;
}

export function equivalence({ equivalent }: Pick<BenchmarkBody, "equivalent">, { samples }: Pick<BenchmarkEvidence, "samples">): string {
  const replays = samples.flatMap((sample) => sample.replays);
  return `Equivalence  ${equivalent ? `all ${replays.length} replays gave the verdict and the observation of the diagnosis, in both arms` : `NOT SHOWN, ${replays.filter(({ asPlanned }) => asPlanned).length} of ${replays.length} replays were as in the diagnosis`}`;
}
