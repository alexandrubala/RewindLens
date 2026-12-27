// The figures of the recorded live runs that the documentation cites, taken out of the private reports.
//
// Numbers, run ids, words from a fixed list, and nothing else: every field is named here. A report counts only when its
// digests fit, its figures follow from its own samples, and it was made on a live cluster.
import { isIntactBenchmark, followsFromSamples, type BenchmarkReport } from "../../src/benchmark/report.ts";
import { followsFromPrepared, type PreparedBenchmarkReport } from "../../src/benchmark/prepared-report.ts";
import { hundredth, medianOf } from "../../src/benchmark/statistics.ts";
import { brokenPairs, countingOf } from "../../src/benchmark/summary.ts";
import { carriedOn, isIntact, type DiagnosisReport } from "../../src/causal/report.ts";
import { digestOf } from "../../src/core/canonical.ts";
import { incidentIds } from "../../src/incidents/index.ts";
import { outcomeOf, type SmokeEvidence } from "../../src/live/smoke.ts";
import type { CleanupReceipt } from "../../src/providers/provider.ts";
import { Refused } from "../demo/projection.ts";

export { Refused };

export const SCHEMA = "rewind.public-evidence/1";
export const NOTICE = "Figures of recorded live runs, taken from private reports that are not public. They hold for the version, host, trace and configuration of their run. This is no signed proof.";

/**
 * Which code made what. The reports name no commit: these are the ones that were current at the time of each run. None of
 * them is the code beside this file.
 */
export const VERSIONS = {
  A: { commits: "2a8493e to f8bc151", what: "before the guest was hardened" },
  B: { commits: "56698dd", what: "the comparison on a prepared disk" },
  C: { commits: "b1ebe39", what: "the hardened guest" },
} as const;
export type Version = keyof typeof VERSIONS;

/** Every run that is cited, with the folder of its report under .forklab/evidence. */
export const RUNS: readonly { readonly name: string; readonly version: Version; readonly commit: string; readonly file: "smoke.json" | "diagnosis.json" | "benchmark.json"; readonly image: "node" | "node, from AWS's mirror" | "the PostgreSQL guest" }[] = [
  { name: "live-smoke", version: "A", commit: "2a8493e", file: "smoke.json", image: "node" },
  { name: "live-smoke-ecr", version: "A", commit: "a64f117", file: "smoke.json", image: "node, from AWS's mirror" },
  { name: "live-v3-smoke", version: "A", commit: "f8bc151", file: "smoke.json", image: "the PostgreSQL guest" },
  { name: "live-v3-hardening-smoke", version: "C", commit: "b1ebe39", file: "smoke.json", image: "the PostgreSQL guest" },
  { name: "live-checkout", version: "A", commit: "0ccf295", file: "diagnosis.json", image: "node" },
  { name: "live-inventory", version: "A", commit: "0ccf295", file: "diagnosis.json", image: "node" },
  { name: "live-inventory-budget", version: "A", commit: "0ccf295", file: "diagnosis.json", image: "node" },
  { name: "live-v3-orders", version: "A", commit: "f8bc151", file: "diagnosis.json", image: "the PostgreSQL guest" },
  { name: "live-v3-hardening-reproduce", version: "C", commit: "b1ebe39", file: "diagnosis.json", image: "the PostgreSQL guest" },
  { name: "live-v3-hardening-orders", version: "C", commit: "b1ebe39", file: "diagnosis.json", image: "the PostgreSQL guest" },
  { name: "live-benchmark-pilot", version: "A", commit: "a64f117", file: "benchmark.json", image: "node" },
  { name: "live-benchmark-inconclusive", version: "A", commit: "a64f117", file: "benchmark.json", image: "node" },
  { name: "live-benchmark-retry-inconclusive", version: "A", commit: "a64f117", file: "benchmark.json", image: "node" },
  { name: "live-benchmark", version: "A", commit: "a64f117", file: "benchmark.json", image: "node, from AWS's mirror" },
  { name: "live-v3-pristine-pilot", version: "B", commit: "56698dd", file: "benchmark.json", image: "the PostgreSQL guest" },
  { name: "live-v3-pristine-full", version: "B", commit: "56698dd", file: "benchmark.json", image: "the PostgreSQL guest" },
];

const need: (holds: boolean, otherwise: string) => asserts holds = (holds, otherwise) => {
  if (!holds) throw new Refused(otherwise);
};
const matching = (form: RegExp) => (value: unknown): string => {
  need(typeof value === "string" && form.test(value), "a run id or a time does not have the expected form");
  return value;
};
const runId = matching(/^\d{8}T\d{6}Z-[0-9a-f]{8}$/);
const instant = matching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/);
const number = (value: unknown): number => {
  need(typeof value === "number" && Number.isFinite(value) && value >= 0, "a figure is no number");
  return value;
};
const whole = (value: unknown): number => {
  need(Number.isSafeInteger(number(value)), "a count is no whole number");
  return value as number;
};
const oneOf = <Word extends string>(words: readonly Word[]) => (value: unknown): Word => {
  const word = words.find((each) => each === value);
  need(word !== undefined, "a word is not one of the known ones");
  return word;
};
const incident = oneOf(incidentIds);
const verdict = oneOf(["fixes", "does-not-fix", "regression"]);

const removedBy = (receipts: readonly CleanupReceipt[]): { removed: number; left: number } => ({ removed: new Set(receipts.flatMap(({ removed }) => removed)).size, left: new Set(receipts.flatMap(({ left }) => left.map(({ id }) => id))).size });

function smokeOf({ digest, body }: SmokeEvidence) {
  need(body.schema === "forklab.smoke/1" && digestOf(body) === digest && body.cluster.live, "a smoke test is not intact, or not live");
  const proofs = (["memory", "disk", "isolation", "egress"] as const).filter((each) => body.proofs[each] === "passed");
  need(outcomeOf(body) === "passed" && body.outcome === "passed" && proofs.length === 4, "a smoke test did not pass");
  return { kind: "smoke" as const, runId: runId(body.run.id), startedAt: instant(body.run.startedAt), proofs, checksPassed: body.checks.length, cleanup: removedBy([body.cleanup]) };
}

function diagnosisOf(report: DiagnosisReport) {
  const { run, body, evidence } = report;
  need(body.schema === "rewind.diagnosis/1" && isIntact(report) && body.provider.live && body.provider.kind === "virtax", "a diagnosis is not intact, or not live");
  const { search } = body;
  need(search?.witness != null, "a diagnosis has no witness");
  const carried = carriedOn(report);
  return {
    kind: "diagnosis" as const, runId: runId(run.id), startedAt: instant(run.startedAt), durationMs: whole(run.durationMs),
    incident: incident(body.incident.id), outcome: oneOf(["diagnosed", "inconclusive"])(body.outcome), claim: oneOf(["global-minimum", "1-minimal", "reproduces"])(body.claim),
    events: body.trace.events.length, witness: search.witness.length, shorterReplayed: search.exact === null ? null : whole(search.exact.evaluated),
    budget: whole(body.settings.maxRuns), parallel: whole(run.maxParallel), replays: evidence.counterfactuals.length,
    byVerdict: { clean: evidence.counterfactuals.filter((row) => row.verdict === "clean").length, reproduces: evidence.counterfactuals.filter((row) => row.verdict === "reproduces").length },
    repairs: body.interventions.map((each) => verdict(each.verdict)),
    marks: carried === null ? null : { forks: carried.forks, same: carried.same, marks: carried.marks },
    cleanup: removedBy([evidence.cleanup, ...evidence.counterfactuals.map(({ cleanup }) => cleanup)]),
  };
}

function benchmarkOf(report: BenchmarkReport | PreparedBenchmarkReport) {
  const { run, body, evidence } = report;
  const prepared = body.schema === "rewind.prepared-benchmark/1" ? (evidence as PreparedBenchmarkReport["evidence"]) : null;
  need(isIntactBenchmark(report as BenchmarkReport) && body.provider.live && body.provider.kind === "virtax", "a benchmark is not intact, or not live");
  need(prepared === null ? followsFromSamples(report as BenchmarkReport) : followsFromPrepared(report as PreparedBenchmarkReport), "the figures of a benchmark do not follow from its samples");
  const { odd, lacking } = brokenPairs(evidence.samples, body);
  need(odd === null && (lacking === null || body.outcome === "inconclusive"), "a benchmark does not have the pairs that it says");
  const replays = evidence.samples.flatMap((sample) => sample.replays);
  const receipts = [evidence.cleanup, ...(prepared === null ? [] : [prepared.removal]), ...evidence.samples.flatMap((sample) => [sample.cleanup, ...sample.replays.map(({ cleanup }) => cleanup)])];
  const { removed, left } = removedBy(receipts);
  const counting = countingOf(evidence.samples);
  const compared = evidence.comparison.withheld === null;
  const pairs = compared
    ? Array.from({ length: body.settings.pairs }, (_, index) => {
        const of = (arm: "fork" | "restart") => counting.find((sample) => sample.pair === index + 1 && sample.arm === arm)!;
        return { first: of("fork").first ? ("fork" as const) : ("restart" as const), forkMs: number(of("fork").totalMs), restartMs: number(of("restart").totalMs) };
      })
    : null;
  const amortized = prepared?.amortized.map(({ arm, perReplayMs }) => [arm, perReplayMs] as const);
  return {
    kind: "benchmark" as const, runId: runId(run.id), startedAt: instant(run.startedAt), durationMs: whole(run.durationMs),
    incident: incident(body.incident.id), disk: prepared === null ? ("made from the image for every start" as const) : ("prepared once, and copied for both arms" as const),
    outcome: oneOf(["measured", "inconclusive"])(body.outcome), workloads: body.plans.map(({ workload }) => whole(workload)), pairsAsked: whole(body.settings.pairs), parallel: whole(body.settings.parallel),
    replays: { made: replays.length, asTheDiagnosis: replays.filter(({ asPlanned }) => asPlanned).length },
    pairs, figures: pairs === null ? null : figuresOf(pairs),
    prepared: prepared === null || pairs === null ? null : {
      preparingMs: number(prepared.preparation?.ms), removingMs: number(prepared.removal.ms),
      eachReplayWithAllOfThatMs: { fork: number(amortized!.find(([arm]) => arm === "fork")![1]), restart: number(amortized!.find(([arm]) => arm === "restart")![1]) },
    },
    // The diagnosis that a benchmark makes first says only how many it removed.
    cleanup: { removed: removed + whole(evidence.planning.removed), left },
  };
}

/** Three figures that are easily taken for each other, from the pairs alone. */
export function figuresOf(pairs: readonly { readonly forkMs: number; readonly restartMs: number }[]) {
  const [forkMs, restartMs, medianOfPairRatios] = [medianOf(pairs.map((pair) => pair.forkMs)), medianOf(pairs.map((pair) => pair.restartMs)), medianOf(pairs.map((pair) => pair.restartMs / pair.forkMs), hundredth)];
  need(forkMs !== null && restartMs !== null && medianOfPairRatios !== null, "there are too few pairs for a median");
  return {
    medianForkMs: forkMs, medianRestartMs: restartMs,
    ratioOfMedians: hundredth(restartMs / forkMs),
    medianOfPairRatios,
    pairsWonByFork: pairs.filter((pair) => pair.forkMs < pair.restartMs).length,
  };
}

/** The image that version C ran in. It is public, and so is its digest. */
export const GUEST = "ghcr.io/alexandrubala/rewindlens-guest-postgres@sha256:f16352aa77253f9f6410219f78924dc1aa107c44253e2fad099a578447e50ea5";
export const SCAN = "v3-security/hardening/trivy-published-amd64.json";
/** What the scanner writes, as far as it is read here. */
export interface Scan {
  readonly Trivy?: { readonly Version?: string };
  readonly CreatedAt: string;
  readonly Metadata: { readonly RepoDigests?: readonly string[] };
  readonly Results?: readonly { readonly Type?: string; readonly Packages?: readonly unknown[]; readonly Vulnerabilities?: readonly unknown[] }[];
}
function scanOf(scan: Scan) {
  need(scan.Metadata.RepoDigests?.includes(GUEST) === true, "the scan is of another image");
  const packages = (type: string) => scan.Results?.find((each) => each.Type === type)?.Packages?.length;
  const scanner = scan.Trivy?.Version;
  need(typeof scanner === "string" && /^\d+\.\d+\.\d+$/.test(scanner), "the scan does not say what made it");
  return { image: GUEST, scanner: `Trivy ${scanner}`, scannedAt: instant(new Date(scan.CreatedAt).toISOString()), packages: { alpine: whole(packages("alpine")), npm: whole(packages("node-pkg")) }, knownFindings: (scan.Results ?? []).reduce((sum, each) => sum + (each.Vulnerabilities?.length ?? 0), 0) };
}

export type Report = SmokeEvidence | DiagnosisReport | BenchmarkReport | PreparedBenchmarkReport;
export type PublicRun = { readonly name: string; readonly version: Version; readonly commit: string; readonly image: string } & (ReturnType<typeof smokeOf> | ReturnType<typeof diagnosisOf> | ReturnType<typeof benchmarkOf>);
export interface PublicEvidence {
  readonly schema: typeof SCHEMA;
  readonly notice: string;
  readonly synthetic: true;
  readonly versions: typeof VERSIONS;
  readonly runs: readonly PublicRun[];
  readonly guest: ReturnType<typeof scanOf>;
}

/** From the reports, by the name of their folder. */
export function projectEvidence(reports: Readonly<Record<string, Report>>, scan: Scan): PublicEvidence {
  const runs = RUNS.map(({ name, version, commit, file, image }): PublicRun => {
    const report = reports[name];
    need(report !== undefined, "a report is missing");
    // What ran in the published image is what was scanned.
    if (version === "C") need(((report as SmokeEvidence).body.image ?? (report as DiagnosisReport).run.image?.reference) === GUEST, "a run of version C was in another image");
    const taken = file === "smoke.json" ? smokeOf(report as SmokeEvidence) : file === "diagnosis.json" ? diagnosisOf(report as DiagnosisReport) : benchmarkOf(report as BenchmarkReport);
    return { name, version, commit, image, ...taken };
  });
  return { schema: SCHEMA, notice: NOTICE, synthetic: true, versions: VERSIONS, runs, guest: scanOf(scan) };
}
