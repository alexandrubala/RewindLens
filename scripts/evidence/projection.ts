// The figures of the recorded live runs that the documentation cites, taken out of the private reports.
//
// Numbers, run ids, words from a fixed list, and nothing else: every field is named here. A report counts only when its
// digests fit, its figures follow from its own samples, and it was made on a live cluster.
import { isIntactBenchmark, followsFromSamples, type BenchmarkReport } from "../../src/benchmark/report.ts";
import { followsFromPrepared, type PreparedBenchmarkReport } from "../../src/benchmark/prepared-report.ts";
import { changedParts } from "../../src/benchmark/prepared.ts";
import { hundredth, medianOf } from "../../src/benchmark/statistics.ts";
import { brokenPairs, countingOf } from "../../src/benchmark/summary.ts";
import { carriedOn, isIntact, type DiagnosisReport } from "../../src/causal/report.ts";
import { recount } from "../../src/causal/recount.ts";
import { digestOf } from "../../src/core/canonical.ts";
import { incidentIds } from "../../src/incidents/index.ts";
import { areasOf, isSmoke, outcomeOf, type SmokeEvidence } from "../../src/live/smoke.ts";
import type { CleanupReceipt } from "../../src/providers/provider.ts";
import { GUEST_IMAGE } from "../../src/live/images.ts";
import { instant, need, Refused, runId } from "../demo/forms.ts";

export { Refused };

export const SCHEMA = "rewind.public-evidence/1";
export const NOTICE = "Figures of recorded live runs, taken from private reports that are not public. They hold for the version, host, trace and configuration of their run. This is no signed proof.";

/**
 * Which code made what. The reports name no commit: these are the ones that were current at the time of each run. A run says
 * nothing about a later one.
 */
export const VERSIONS = {
  A: { commits: "2a8493e to f8bc151", what: "before the guest was hardened" },
  B: { commits: "56698dd", what: "the comparison on a prepared disk" },
  C: { commits: "b1ebe39", what: "the hardened guest" },
  D: { commits: "952b4a9", what: "the code after its audit" },
  E: { commits: "f4f513a", what: "Virtax resilience and recovery" },
  F: { commits: "1035462", what: "bounded calls, signed evidence and the local tenant broker" },
  G: { commits: "ff3da42", what: "corrected prepared-disk content reader" },
  H: { commits: "afd0b72", what: "strict capture provenance, protected agent attestation and automatic crash recovery" },
  I: { commits: "4de835e", what: "every shorter trace, repair and control confirmed by replays that agree, and a second case on PostgreSQL" },
} as const;
export type Version = keyof typeof VERSIONS;
/** The numbers under which the later ones were published. The letters before them had none of their own. */
export const RELEASES: Readonly<Partial<Record<Version, number>>> = { E: 4, F: 5, G: 5, H: 6, I: 7 };

export interface CitedRun {
  /** The folder of its report under .forklab/evidence. */
  readonly name: string;
  readonly version: Version;
  readonly commit: string;
  readonly file: "smoke.json" | "diagnosis.json" | "benchmark.json";
  readonly image: "node" | "node, from AWS's mirror" | "the PostgreSQL guest";
  /** Of the conclusions that were read before they were cited. A report with any other is refused, however well it is sealed. */
  readonly digest?: string;
  /** Of the complete recorded report, including measurements; conclusions alone do not distinguish timing samples. */
  readonly wholeDigest?: string;
}

/** Every run that is cited. */
export const RUNS: readonly CitedRun[] = [
  { name: "live-smoke", version: "A", commit: "2a8493e", file: "smoke.json", image: "node", digest: "4cd063c77758ac972c232f261e2cfb155eb22df098f354be0f3d824a7d2338d9" },
  { name: "live-smoke-ecr", version: "A", commit: "a64f117", file: "smoke.json", image: "node, from AWS's mirror", digest: "d8482e33a4bef60a4a3601c701a37882d8af63961a557a00c80a77a337f36895" },
  { name: "live-v3-smoke", version: "A", commit: "f8bc151", file: "smoke.json", image: "the PostgreSQL guest", digest: "386f831432c168878b0941da70d780df6b48800d770c5b0eb8f99d9ded68fdc3" },
  { name: "live-v3-hardening-smoke", version: "C", commit: "b1ebe39", file: "smoke.json", image: "the PostgreSQL guest", digest: "424dc02f616c625a94d89d3d7062a18cb1b2eec79d48f3a478d9d95866385058" },
  { name: "live-checkout", version: "A", commit: "0ccf295", file: "diagnosis.json", image: "node", digest: "9c44724869d72e7b8f2881da6b5aaf71e90c232e719fbd159f29aee2d5c9f0a7" },
  { name: "live-inventory", version: "A", commit: "0ccf295", file: "diagnosis.json", image: "node", digest: "b284ea1f1c3bbb5617af2919b59849ce739dbc9a9a158398338ffeddde0cfe4f" },
  { name: "live-inventory-budget", version: "A", commit: "0ccf295", file: "diagnosis.json", image: "node" },
  { name: "live-v3-orders", version: "A", commit: "f8bc151", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "a8846027e160486c07c61cdc2e470b5f55a8fe697fd534fac45767a152a1fed3" },
  { name: "live-v3-hardening-reproduce", version: "C", commit: "b1ebe39", file: "diagnosis.json", image: "the PostgreSQL guest" },
  { name: "live-v3-hardening-orders", version: "C", commit: "b1ebe39", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "472ddc147990e70ea3a7ab4fd16def521d8bac05d211c6845dc66589564d6d8a" },
  { name: "live-v3-audit-smoke", version: "D", commit: "952b4a9", file: "smoke.json", image: "the PostgreSQL guest", digest: "b5b8b2b55eb755bba82c20fb07aeeb38d4dfa741e96a76888a376e8dd7e7b965" },
  { name: "live-v3-audit-reproduce", version: "D", commit: "952b4a9", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "1080a096cc9a2feb99d482d631a33217feac20a8429341364b73e86aca9b2f47" },
  { name: "live-v3-audit-orders", version: "D", commit: "952b4a9", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "59314e47df387cfc90e18f1d528294579abc276b050137698f8afd36debf3d1c" },
  { name: "live-benchmark-pilot", version: "A", commit: "a64f117", file: "benchmark.json", image: "node" },
  { name: "live-benchmark-inconclusive", version: "A", commit: "a64f117", file: "benchmark.json", image: "node" },
  { name: "live-benchmark-retry-inconclusive", version: "A", commit: "a64f117", file: "benchmark.json", image: "node" },
  { name: "live-benchmark", version: "A", commit: "a64f117", file: "benchmark.json", image: "node, from AWS's mirror", digest: "77fffcbb6fcd1ec9a910d06b9ef6a01748359ad710e1a61dda66a9034c42b262" },
  { name: "live-v3-pristine-pilot", version: "B", commit: "56698dd", file: "benchmark.json", image: "the PostgreSQL guest" },
  { name: "live-v3-pristine-full", version: "B", commit: "56698dd", file: "benchmark.json", image: "the PostgreSQL guest", digest: "89798a76ea571889963636fe80f602a04c7002699c23ac4c19b065903a43189e" },
  { name: "live-v4-f4f513a-smoke", version: "E", commit: "f4f513a", file: "smoke.json", image: "the PostgreSQL guest", digest: "586aa4c6d27956426c8c6de914e55c57a6c761fb6bb1372b1224d7c3d9f0b031" },
  { name: "live-v4-f4f513a-reproduce", version: "E", commit: "f4f513a", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "1080a096cc9a2feb99d482d631a33217feac20a8429341364b73e86aca9b2f47" },
  { name: "live-v4-f4f513a-orders", version: "E", commit: "f4f513a", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "310cfe4b1d000a5942390b88575d2ffb28ee5a138dd1084116d6b2c742429598" },
  { name: "live-v4-f4f513a-node-smoke", version: "E", commit: "f4f513a", file: "smoke.json", image: "node, from AWS's mirror", digest: "06fc4740ee18bca3477fb38572f822ea172f41ff226e22adb4cc457a54d3f346" },
  { name: "live-v4-f4f513a-prepared-benchmark", version: "E", commit: "f4f513a", file: "benchmark.json", image: "node, from AWS's mirror", digest: "24740fb0a2fc6981b529668b6bbb7b03d342f7fe4e1ad4cf711f8e2a94d619dc" },
  { name: "live-v5-1035462-smoke", version: "F", commit: "1035462", file: "smoke.json", image: "the PostgreSQL guest", digest: "4585f84b33a9ccf1c0c00eaf94ce5dcfa5239ba680534576a33e5492de9a7a1a" },
  { name: "live-v5-1035462-reproduce", version: "F", commit: "1035462", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "0a2b85bbf89dfc0c1a277d51dd2e03d3a896c1c88b87ac37b80b3111f49fe785" },
  { name: "live-v5-1035462-orders", version: "F", commit: "1035462", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "8d5b9efb5380c0a8904b0fac79382fbf0ce7fdb295af0bd0f01a47df7157f755" },
  { name: "live-v5-1035462-node-smoke", version: "F", commit: "1035462", file: "smoke.json", image: "node, from AWS's mirror", digest: "4a2c4d0bcf7a02624e8d12af78b31b3278b33bc6b5d461b566b1f1bee3323371" },
  { name: "live-v5-1035462-prepared-benchmark", version: "F", commit: "1035462", file: "benchmark.json", image: "node, from AWS's mirror", digest: "24740fb0a2fc6981b529668b6bbb7b03d342f7fe4e1ad4cf711f8e2a94d619dc" },
  { name: "live-v5-ff3da42-node-smoke", version: "G", commit: "ff3da42", file: "smoke.json", image: "node, from AWS's mirror", digest: "cb5585ab64aa19152d22ce23c816bc59e9038102ab3d4f52126b1a51836d4e49" },
  { name: "live-v5-ff3da42-disk-compare", version: "G", commit: "ff3da42", file: "benchmark.json", image: "node, from AWS's mirror", digest: "8b5612c2770535e73fb58c68abbf951592235fb47a08e08746220e9344849571" },
  { name: "live-v5-ff3da42-smoke", version: "G", commit: "ff3da42", file: "smoke.json", image: "the PostgreSQL guest", digest: "a6033ccf08d5b6069ff0a3c093eef9c6f15169b5f688d4ed3f915558f8ebfc36" },
  { name: "live-v5-ff3da42-reproduce", version: "G", commit: "ff3da42", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "dddee5cfd8c35a4c8de63a78c807a2bb09e98dabcf3ad76e694d0f6516f8c46b" },
  { name: "live-v5-ff3da42-orders", version: "G", commit: "ff3da42", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "59314e47df387cfc90e18f1d528294579abc276b050137698f8afd36debf3d1c" },
  { name: "live-v5-ff3da42-prepared-benchmark", version: "G", commit: "ff3da42", file: "benchmark.json", image: "node, from AWS's mirror", digest: "208a265b132165946b82b68f911bc31d17e0cf519146cc018cb27f3b0bd6b7d4" },
  { name: "live-v6-afd0b72-node-smoke", version: "H", commit: "afd0b72", file: "smoke.json", image: "node, from AWS's mirror", digest: "9fe11c8b63d90fae0ff2427045f64a2cb9afb3646896a0843d73cf2ec1ba0a9c", wholeDigest: "ce9c6bae1a896f949ee6c8c89a412bd2210315011eb7ba11e5e18b04bf4aa606" },
  { name: "live-v6-afd0b72-smoke", version: "H", commit: "afd0b72", file: "smoke.json", image: "the PostgreSQL guest", digest: "51fd969d635037f75f239a02553dfba6f2a2ab50d3b9479c7f9cfc6020565306", wholeDigest: "185425631b4057a8807f43269ae97b8b10773f3661c5a7e17592c2e9ed833bee" },
  { name: "live-v6-afd0b72-reproduce", version: "H", commit: "afd0b72", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "c74ee93acf1922c7a20a72dcb9e3e09109986db0f215695d7f86117d388b6c5e", wholeDigest: "941f3930a9920439a132a13611efa20d58f56e32d3ae7123105544878ad0833f" },
  { name: "live-v6-afd0b72-orders", version: "H", commit: "afd0b72", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "ab3420173b5384b58451209e175d5a9ed9805a12a27c47da7e6e86695c6d5235", wholeDigest: "309fa6a644ef9b72fa8d58c8f0b0158ce34b56d32d5773465472f8311c9b9239" },
  { name: "live-v6-afd0b72-prepared-benchmark", version: "H", commit: "afd0b72", file: "benchmark.json", image: "node, from AWS's mirror", digest: "208a265b132165946b82b68f911bc31d17e0cf519146cc018cb27f3b0bd6b7d4", wholeDigest: "11ae456c3a97e90174eb5e03be93083dca9514db116c9c799608f1d0b00cdf10" },
  { name: "live-v7-4de835e-smoke", version: "I", commit: "4de835e", file: "smoke.json", image: "the PostgreSQL guest", digest: "5b29f11a6c7160d724379adb5746925c36a46ba7fe132120fa1d79eeea1865a8", wholeDigest: "3695a02fc205360fc37d10f2915a4c5dde25e30f6b246d3f1d9acad65d2120c1" },
  { name: "live-v7-4de835e-reproduce", version: "I", commit: "4de835e", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "c74ee93acf1922c7a20a72dcb9e3e09109986db0f215695d7f86117d388b6c5e", wholeDigest: "32c1e7c6a243d29612ae0b89a4c6a643a1fcf3b9e2b3c073263062abfc52c7a8" },
  // Twice the same conclusions, down to their digest. Only the digest of the whole report tells the two runs apart.
  { name: "live-v7-4de835e-orders-1", version: "I", commit: "4de835e", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "90380dbdf38732e39b68f6d2bae66bcde3934ea75f41adc65065e142b9cbbd43", wholeDigest: "b2d1b432e426f579b575ba1ac0205f8ca5c3ae1f6494e59c3b7f7fca2ab313ab" },
  { name: "live-v7-4de835e-orders-2", version: "I", commit: "4de835e", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "90380dbdf38732e39b68f6d2bae66bcde3934ea75f41adc65065e142b9cbbd43", wholeDigest: "f515293fe3c9f2e0a5d912b0cd6bfcadadebf431d698320951dc712caa26dea7" },
  { name: "live-v7-4de835e-holds", version: "I", commit: "4de835e", file: "diagnosis.json", image: "the PostgreSQL guest", digest: "97ca416d409312975219198404d33da5383550b2899401d049818d00b9154d84", wholeDigest: "01332ece44395baff6056441ecda051428e6d5fadfe0e6fc40323f2823c943d0" },
  { name: "live-v7-4de835e-node-smoke", version: "I", commit: "4de835e", file: "smoke.json", image: "node, from AWS's mirror", digest: "7d54567c2a1720d47ddd7eab12e125712752c83f1aa0c856acdbbec0419e921e", wholeDigest: "a3e877728705edd3c98c5147de169718ed800e093c469320d4868c5e24075069" },
  { name: "live-v7-4de835e-prepared-benchmark", version: "I", commit: "4de835e", file: "benchmark.json", image: "node, from AWS's mirror", digest: "22c8fd90bc4302d6c44bc2a265075f9baa29300aa36703e71fc59da7b65aa177", wholeDigest: "bd6b5ffbae625a5072e790438c53473783856205319c02dc3814ee274e955c4a" },
];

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
  need(isSmoke(body.schema) && digestOf(body) === digest && body.cluster.live, "a smoke test is not intact, or not live");
  const proofs = areasOf(body.schema);
  need(outcomeOf(body) === "passed" && body.outcome === "passed" && proofs.every((each) => body.proofs[each] === "passed"), "a smoke test did not pass");
  return { kind: "smoke" as const, runId: runId(body.run.id), startedAt: instant(body.run.startedAt), proofs, checksPassed: body.checks.length, cleanup: removedBy([body.cleanup]) };
}

function diagnosisOf(report: DiagnosisReport) {
  const { run, body, evidence } = report;
  need(body.schema === "rewind.diagnosis/1" && isIntact(report) && body.provider.live && body.provider.kind === "virtax", "a diagnosis is not intact, or not live");
  const { search } = body;
  need(search?.witness != null, "a diagnosis has no witness");
  const carried = carriedOn(report);
  const { confidence, confirmRuns } = body.settings;
  const counted = confidence === undefined ? null : recount(report);
  need(counted === null || (confidence === "strict" && counted.rehearsals !== null && counted.unfounded.length === 0), "a diagnosis claims what its replays do not show");
  return {
    kind: "diagnosis" as const, runId: runId(run.id), startedAt: instant(run.startedAt), durationMs: whole(run.durationMs),
    incident: incident(body.incident.id), outcome: oneOf(["diagnosed", "inconclusive"])(body.outcome), claim: oneOf(["global-minimum", "1-minimal", "reproduces"])(body.claim),
    events: body.trace.events.length, witness: search.witness.length, shorterReplayed: search.exact === null ? null : whole(search.exact.lengths?.reduce((sum, { ruledOut }) => sum + ruledOut, 0) ?? search.exact.evaluated),
    // Only where every shorter selection and every test of a repair had to be confirmed. The runs before had one replay for each, and say nothing here.
    ...(counted === null ? {} : { confirmations: whole(confirmRuns), shorterReplays: whole(counted.shorter.replays), rehearsals: { asked: whole(counted.rehearsals!.asked), shown: whole(counted.rehearsals!.shown), replays: whole(counted.rehearsals!.replays) } }),
    budget: whole(body.settings.maxRuns), parallel: whole(run.maxParallel), replays: evidence.counterfactuals.length,
    byVerdict: { clean: evidence.counterfactuals.filter((row) => row.verdict === "clean").length, reproduces: evidence.counterfactuals.filter((row) => row.verdict === "reproduces").length },
    repairs: body.interventions.map((each) => verdict(each.verdict)),
    marks: carried === null ? null : { forks: carried.forks, same: carried.same, marks: carried.marks },
    cleanup: removedBy([evidence.cleanup, ...evidence.counterfactuals.map(({ cleanup }) => cleanup)]),
  };
}

export function benchmarkOf(report: BenchmarkReport | PreparedBenchmarkReport) {
  const { run, body, evidence } = report;
  const prepared = body.schema === "rewind.prepared-benchmark/1" ? (evidence as PreparedBenchmarkReport["evidence"]) : null;
  need(isIntactBenchmark(report as BenchmarkReport) && body.provider.live && body.provider.kind === "virtax", "a benchmark is not intact, or not live");
  need(prepared === null ? followsFromSamples(report as BenchmarkReport) : followsFromPrepared(report as PreparedBenchmarkReport), "the figures of a benchmark do not follow from its samples");
  need(!("bootDisk" in body) || body.bootDisk?.pinned === undefined, "a benchmark on a pinned disk is another one than those shown here, and nothing here would say so");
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
  const inspection = prepared?.inspection;
  const contents = inspection?.contents;
  if (inspection?.contentsCompared) {
    need(contents?.after != null && changedParts(contents.before, contents.after) === null && contents.before.files === contents.after.files && contents.before.bytes === contents.after.bytes, "the disk contents are not the same");
  }
  const diskContents = inspection?.contentsCompared && contents?.after != null ? { files: whole(contents.after.files), bytes: whole(contents.after.bytes), identical: true as const } : undefined;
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
    ...(diskContents === undefined ? {} : { diskContents }),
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

/** The image that versions C and D ran in. It is public, and so is its digest. */
export const GUEST = GUEST_IMAGE;
export const SCAN = "v3-security/hardening/trivy-published-amd64.json";
/** What the scanner writes, as far as it is read here. */
export interface Scan {
  readonly Trivy?: { readonly Version?: string };
  readonly CreatedAt: string;
  readonly Metadata: { readonly RepoDigests?: readonly string[] };
  readonly Results?: readonly { readonly Type?: string; readonly Packages?: readonly unknown[]; readonly Vulnerabilities?: readonly unknown[] }[];
}
export function scanOf(scan: Scan) {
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

/** Whether a report is the one that was read. The message names the folder and nothing out of it. */
export function needRead(name: string, report: Report): void {
  const run = RUNS.find((each) => each.name === name);
  need(run?.digest !== undefined && run.digest === report.digest, `the report in ${name} has other conclusions than those that were read. Read it, and then write its digest into scripts/evidence/projection.ts`);
  need(run.wholeDigest === undefined || digestOf(report) === run.wholeDigest, `the complete report in ${name} differs from the one that was read`);
}

/** Versions C and D ran in the published image, which is the one that was scanned. */
export function needGuest(version: Version, report: Report, image?: CitedRun["image"]): void {
  if (version !== "C" && version !== "D" && !(["E", "F", "G", "H", "I"].includes(version) && image === "the PostgreSQL guest")) return;
  need(((report as SmokeEvidence).body.image ?? (report as DiagnosisReport).run.image?.reference) === GUEST, `a run of version ${version} was in another image`);
}

/** From the reports, by the name of their folder. */
export function projectEvidence(reports: Readonly<Record<string, Report>>, scan: Scan): PublicEvidence {
  const runs = RUNS.map(({ name, version, commit, file, image, digest }): PublicRun => {
    const report = reports[name];
    need(report !== undefined, "a report is missing");
    needGuest(version, report, image);
    const taken = file === "smoke.json" ? smokeOf(report as SmokeEvidence) : file === "diagnosis.json" ? diagnosisOf(report as DiagnosisReport) : benchmarkOf(report as BenchmarkReport);
    if (digest !== undefined) needRead(name, report);
    return { name, version, commit, image, ...taken };
  });
  return { schema: SCHEMA, notice: NOTICE, synthetic: true, versions: VERSIONS, runs, guest: scanOf(scan) };
}
