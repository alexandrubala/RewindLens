// Turns private reports of live runs into the little that the public demo may show.
//
// Nothing is copied and then cleaned: every field is written here by name, and what is not named does not get out. A
// report counts only when its digests fit, when it was made on a live cluster with a smoke test behind it, and when its
// claims can be counted again from its own replays. Titles and other prose come from this repository, after the report
// was seen to be about the very same trace, application and repairs. What comes out is no signed proof of anything.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isIntactBenchmark, followsFromSamples, type BenchmarkReport } from "../../src/benchmark/report.ts";
import type { Counterfactual } from "../../src/causal/diagnosis.ts";
import type { RehearsalResult } from "../../src/causal/rehearsal.ts";
import type { PreparedBenchmarkReport } from "../../src/benchmark/prepared-report.ts";
import { carriedOn, isIntact, type DiagnosisReport } from "../../src/causal/report.ts";
import { recount } from "../../src/causal/recount.ts";
import type { Verdict } from "../../src/causal/search.ts";
import { Dependencies, type Trace } from "../../src/causal/trace.ts";
import { byCodeUnit, canonicalJson, digestOf, sha256 } from "../../src/core/canonical.ts";
import { isReviewed, isReviewedGuest, wordsReadOf } from "../../src/evidence/known.ts";
import type { Kind } from "../../src/evidence/reading.ts";
import type { RunInfo } from "../../src/experiment/report.ts";
import { patched, readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { isSmoke, outcomeOf, proofsFrom, type SmokeEvidence } from "../../src/live/smoke.ts";
import { benchmarkOf, needGuest, needRead, RELEASES, RUNS, scanOf, type Report, type Scan, type Version } from "../evidence/projection.ts";
import { count, digest, instant, millis, need, raise, Refused, runId } from "./forms.ts";

export { Refused };

export const SCHEMA = "rewind.public-projection/3";
export const NOTICE =
  "Derived from recorded live Virtax runs; no microVM executing in browser; raw private report not embedded; projection is not original signed proof";

const VERDICTS: readonly Verdict[] = ["reproduces", "clean", "other-failure", "invalid", "inconclusive"];
const verdictOf = (value: unknown): Verdict => VERDICTS.find((each) => each === value) ?? raise("a verdict is not one of the known ones");

export interface Origin {
  readonly runId: string;
  readonly startedAt: string;
  readonly durationMs: number;
  /** Of the conclusions in the private report. A browser cannot check it, since it does not have that report. */
  readonly sourceDigest: string;
  readonly smokeRunId: string;
}

export interface Answer {
  readonly kept: readonly string[];
  readonly verdict: Verdict;
  readonly replays: number;
  readonly reason: string | null;
}

export interface RehearsalOutcome {
  readonly pass: boolean;
  readonly reproduces: boolean;
}

export interface PublicIncident {
  readonly id: string;
  readonly title: string;
  readonly synthetic: true;
  readonly origin: Origin;
  readonly seed: number;
  readonly failure: { readonly invariant: string; readonly subject: string; readonly found: number };
  readonly events: readonly { readonly id: string; readonly action: string; readonly about: string; readonly needs: readonly string[] }[];
  readonly suspended: readonly string[];
  readonly claim: "global-minimum" | "1-minimal";
  readonly witness: readonly string[];
  readonly reductions: readonly (readonly string[])[];
  readonly deletions: readonly { readonly event: string; readonly kept: readonly string[]; readonly verdict: Verdict; readonly replays: number }[];
  /** Selections with fewer events than the witness that can happen, and how many of them were replayed. */
  readonly shorter: { readonly possible: number; readonly replayed: number; readonly failed: number };
  /** Agreeing replays, each on a fork of its own, behind every selection in `shorter`. Absent for a report from before they were confirmed: one was enough there. */
  readonly confirmations?: number;
  /** Every test of a repair, of the same without one and on a fresh start: how many there were, how many of them enough agreeing replays show, and those replays. Absent where one was enough too. */
  readonly rehearsals?: { readonly asked: number; readonly shown: number; readonly replays: number };
  readonly steps: readonly { readonly id: string; readonly notes: readonly string[] }[];
  /** Every selection that was replayed on the captured moment of the unrepaired program, and nothing else. */
  readonly answers: readonly Answer[];
  readonly freshStart: Readonly<Record<"strict" | "lenient" | "recorded", { readonly verdict: Verdict; readonly reason: string | null; readonly skipped: readonly string[] }>>;
  readonly repairs: readonly {
    readonly id: string;
    readonly title: string;
    readonly hypothesis: string;
    readonly verdict: "fixes" | "does-not-fix" | "regression";
    readonly checks: Readonly<Record<"witness" | "recorded" | "ordinary" | "cleanRoom", RehearsalOutcome>>;
  }[];
  readonly replays: { readonly total: number; readonly byPurpose: Readonly<Record<string, number>>; readonly byVerdict: Readonly<Record<string, number>>; readonly mostAtOnce: number };
  readonly cleanup: { readonly removed: number; readonly left: number };
  readonly isolation: { readonly sourceUnchanged: true; readonly bystanderUnchanged: true };
}

export interface PublicSmoke {
  readonly runId: string;
  readonly startedAt: string;
  readonly sourceDigest: string;
  readonly proofs: Readonly<Record<"memory" | "disk" | "isolation" | "egress", "passed">>;
  readonly checksPassed: number;
  /** A counter that lives in memory alone, in the captured machine and two forks, before and after one fork counts on. */
  readonly counters: { readonly before: readonly number[]; readonly after: readonly number[] };
  readonly cleanup: { readonly removed: number; readonly left: number };
}

export interface PublicBenchmark {
  readonly origin: Origin;
  readonly incident: string;
  readonly title: string;
  readonly events: number;
  readonly selections: number;
  readonly workload: number;
  readonly unit: string;
  readonly parallel: number;
  readonly mostMachinesAtOnce: { readonly fork: number; readonly restart: number };
  readonly pairs: readonly { readonly forkMs: number; readonly restartMs: number; readonly first: "fork" | "restart" }[];
  readonly medianMs: { readonly fork: number; readonly restart: number };
  /** Medians for one replay. Making a disk from the image is part of `start`. */
  readonly eachReplayMs: { readonly fork: number; readonly restartStart: number; readonly restartImageDisk: number; readonly restartWarmUp: number };
  readonly restartOverFork: number;
  readonly pairsWonByFork: number;
  readonly replays: { readonly total: number; readonly asInDiagnosis: number };
  readonly cleanup: { readonly removed: number; readonly left: number };
}

/** By how many marks a fork shows that it is the captured programs going on, how many forks had all of them, and of what they are. No value of a mark. */
export interface PublicContinuity {
  readonly marks: number;
  readonly forks: number;
  readonly same: number;
  readonly of: { readonly application: number; readonly postgres: number; readonly connections: readonly number[] };
}
/** The program as it is, in the same tests as its repairs. */
export type PublicControls = Readonly<Record<"witness" | "ordinary" | "cleanRoom", RehearsalOutcome>>;

/** What `orders` has beyond the other cases: a database whose transaction is open while the machine is captured. */
export interface PublicPostgres {
  /** What PostgreSQL and the application said of themselves at the captured moment. Only made-up goods and orders. */
  readonly moment: { readonly open: string; readonly idle: string; readonly statement: string; readonly read: Readonly<Record<string, number>>; readonly written: readonly string[] };
  readonly continuity: PublicContinuity;
  readonly unrepaired: PublicControls;
  /** The whole diagnosis a second time, by the same code. Its conclusions have the same digest, and it is another run. */
  readonly again: { readonly origin: Origin; readonly forks: number; readonly same: number; readonly replays: number; readonly cleanup: { readonly removed: number; readonly left: number } };
  /** Whole diagnoses by earlier versions that came to the same conclusions. They asked for fewer replays, and that is not compared. */
  readonly before: readonly { readonly version: Version; readonly commit: string; readonly runId: string; readonly startedAt: string; readonly forks: number; readonly same: number }[];
}

/** What `holds` has beyond the other cases: a moment at which no transaction is open and the books are in order. */
export interface PublicHolds {
  readonly moment: { readonly order: string; readonly sku: string; readonly held: number; readonly onHand: Readonly<Record<string, number>>; readonly transactionsOpen: number };
  readonly continuity: PublicContinuity;
  readonly unrepaired: PublicControls;
  readonly upstream: PublicUpstream;
}

/**
 * The race that `holds` is modelled on, on the official WooCommerce. RewindLens did not run it and Virtax did not either: these are
 * local containers and a gate, from scripts/upstream. It stands beside the live run and is no part of it.
 */
export interface PublicUpstream {
  readonly issue: string;
  readonly version: string;
  /** While the first order waits right before its status is written, and right after. */
  readonly before: { readonly rounds: number; readonly secondRefused: number };
  readonly after: { readonly rounds: number; readonly soldTwice: number };
}

/** The two ends of the recording, on a cluster: nothing, and everything. */
export interface PublicReproduction {
  readonly origin: Origin;
  readonly clean: number;
  readonly reproduces: number;
  readonly continuity: { readonly marks: number; readonly forks: number; readonly same: number };
  readonly smoke: PublicSmoke;
  readonly cleanup: { readonly removed: number; readonly left: number };
}

/** The comparison in which both arms copy a disk that was prepared once. */
export interface PublicPrepared {
  readonly origin: Origin;
  readonly incident: string;
  readonly workload: number;
  readonly unit: string;
  readonly parallel: number;
  readonly pairs: readonly { readonly forkMs: number; readonly restartMs: number; readonly first: "fork" | "restart" }[];
  readonly medianMs: { readonly fork: number; readonly restart: number };
  readonly medianOfPairRatios: number;
  readonly ratioOfMedians: number;
  readonly pairsWonByFork: number;
  readonly preparing: { readonly ms: number; readonly removingMs: number; readonly eachReplayMs: { readonly fork: number; readonly restart: number }; readonly ratio: number };
  readonly replays: { readonly total: number; readonly asInDiagnosis: number };
  /** The smoke test that it rests on, in the image that it ran in. */
  readonly smoke: PublicSmoke;
  readonly cleanup: { readonly removed: number; readonly left: number };
}

/** What was shown of the code on a computer and not on a cluster. No report says it: it is written down here. */
export interface PublicChecks {
  readonly commit: string;
  readonly tests: { readonly passed: number; readonly of: number };
  readonly findingsFixed: number;
  readonly refusedAttempts: number;
}
/**
 * The tests are those of `4de835e`, all of them one after the other in 1,014.98 s, with none failed, cancelled or skipped. They were
 * run apart from whoever wrote them. What this repository gained after that commit is not in the count. The attempts are those of
 * test/support/intruder, in local containers.
 */
export const CHECKS: PublicChecks = { commit: "4de835e", tests: { passed: 1230, of: 1230 }, findingsFixed: 8, refusedAttempts: 32 };

export interface Projection {
  readonly schema: typeof SCHEMA;
  readonly notice: typeof NOTICE;
  readonly incidents: readonly PublicIncident[];
  readonly postgres: PublicPostgres;
  readonly holds: PublicHolds;
  readonly audited: PublicReproduction;
  readonly smoke: PublicSmoke;
  readonly prepared: PublicPrepared;
  /** The older comparison, in which every start made its disk from the image. */
  readonly benchmark: PublicBenchmark;
  readonly guest: Omit<ReturnType<typeof scanOf>, "image">;
  readonly checks: PublicChecks;
  /** Which commit made which run. The reports do not say it. */
  readonly commits: Readonly<Record<string, string>>;
  /** The number of the version as it was published, or null for one from before they had any. */
  readonly releases: Readonly<Record<string, number | null>>;
}

export interface Sources {
  readonly checkout: DiagnosisReport;
  readonly inventory: DiagnosisReport;
  readonly orders: DiagnosisReport;
  /** The same once more, by the same code. */
  readonly ordersAgain: DiagnosisReport;
  /** By three versions before the one that is shown. */
  readonly ordersH: DiagnosisReport;
  readonly ordersC: DiagnosisReport;
  readonly ordersA: DiagnosisReport;
  readonly holds: DiagnosisReport;
  readonly reproduction: DiagnosisReport;
  readonly smoke: SmokeEvidence;
  readonly ordersSmoke: SmokeEvidence;
  readonly benchmark: BenchmarkReport;
  readonly benchmarkSmoke: SmokeEvidence;
  readonly prepared: PreparedBenchmarkReport;
  readonly preparedSmoke: SmokeEvidence;
}

/** The folder of each report under .forklab/evidence. Another file reads from it which commit made it, and what its digest is. */
export const FOLDERS: Readonly<Record<keyof Sources, string>> = {
  checkout: "live-checkout", inventory: "live-inventory", smoke: "live-smoke",
  orders: "live-v7-4de835e-orders-1", ordersAgain: "live-v7-4de835e-orders-2", holds: "live-v7-4de835e-holds", reproduction: "live-v7-4de835e-reproduce", ordersSmoke: "live-v7-4de835e-smoke",
  ordersH: "live-v6-afd0b72-orders", ordersC: "live-v3-hardening-orders", ordersA: "live-v3-orders",
  prepared: "live-v7-4de835e-prepared-benchmark", preparedSmoke: "live-v7-4de835e-node-smoke", benchmark: "live-benchmark", benchmarkSmoke: "live-smoke-ecr",
};
const runOf = (name: string) => RUNS.find((each) => each.name === FOLDERS[name as keyof Sources]) ?? raise("a report is not one of those that are cited");

/** Holds every report to the digest of the one that was read, so that a good seal on something else is not enough. */
export function needAllRead(sources: Sources): void {
  for (const [name, report] of Object.entries(sources) as [keyof Sources, Report][]) {
    needRead(FOLDERS[name], report);
    needGuest(runOf(name).version, report, runOf(name).image);
  }
}

export function project(sources: Sources, scan: Scan): Projection {
  const { checkout, inventory, orders, ordersAgain, ordersH, ordersC, ordersA, holds, reproduction, smoke, ordersSmoke, benchmark, benchmarkSmoke, prepared, preparedSmoke } = sources;
  const { image: _public, ...guest } = scanOf(scan);
  return {
    schema: SCHEMA,
    notice: NOTICE,
    incidents: [projectIncident("checkout", checkout, smoke), projectIncident("inventory", inventory, smoke), projectIncident("orders", orders, ordersSmoke), projectIncident("holds", holds, ordersSmoke)],
    postgres: projectPostgres(orders, projectAgain(orders, ordersAgain, ordersSmoke), [["ordersH", ordersH], ["ordersC", ordersC], ["ordersA", ordersA]]),
    holds: projectHolds(holds, projectUpstream(JSON.parse(readFileSync(UPSTREAM, "utf8")))),
    audited: projectReproduction(reproduction, ordersSmoke),
    smoke: projectSmoke(smoke),
    prepared: projectPrepared(prepared, preparedSmoke),
    benchmark: projectBenchmark(benchmark, benchmarkSmoke),
    guest,
    checks: CHECKS,
    commits: Object.fromEntries(Object.keys(FOLDERS).map((name) => [name, runOf(name).commit])),
    releases: Object.fromEntries(Object.keys(FOLDERS).map((name) => [name, RELEASES[runOf(name).version] ?? null])),
  };
}

/** The gate of the project itself, once more: a live cluster, and a smoke test that vouches for its memory. */
function checkLive(what: string, run: RunInfo, provider: DiagnosisReport["body"]["provider"], forks: string, smoke: SmokeEvidence): string {
  need(provider.kind === "virtax" && provider.live && provider.capturesMemory && forks === "memory", `${what} was not made on forks of live memory. MOCK is never shown here as a live run`);
  const { live } = run;
  need(live !== undefined, `${what} names no smoke test`);
  projectSmoke(smoke);
  need(live.memoryProof.digest === smoke.digest && live.memoryProof.runId === smoke.body.run.id, `${what} rests on another smoke test`);
  need(live.apiSha256 === smoke.body.client.apiSha256 && live.build === smoke.body.cluster.build, `${what} and its smoke test are of different clusters`);
  return runId(smoke.body.run.id);
}

const originOf = (run: RunInfo, sourceDigest: string, smokeRunId: string): Origin => ({
  runId: runId(run.id),
  startedAt: instant(run.startedAt),
  durationMs: millis(run.durationMs, "how long a run took"),
  sourceDigest: digest(sourceDigest),
  smokeRunId,
});

/** So that every text shown comes from this repository, and is about what ran. */
function checkCode(what: string, { incident, trace }: Pick<DiagnosisReport["body"], "incident" | "trace">) {
  const ours = incidentOf(incident.id);
  const recording: Trace = readTrace(tracePath(ours.id));
  need(incident.synthetic === true && ours.synthetic === true, `${what} is not synthetic`);
  need(isReviewed(ours.id) && isReviewedGuest(ours.id, incident.guestSha256), `${what} is about a fixture that was changed since it was read for the public`);
  need(canonicalJson(trace) === canonicalJson(recording) && sha256(ours.app) === incident.appSha256, `${what} was made from another trace or application than this repository has`);
  /** Only a sentence that this very application is known to say. */
  const said = (kind: Kind) => (text: string): string => {
    need(wordsReadOf(ours.id)?.[kind](text) === true, `${what} has a ${kind} that nobody has read`);
    return text;
  };
  return { ours, recording, said };
}

const SEARCHES: readonly string[] = ["baseline", "confirm", "reduce", "recheck", "exact"];
const PURPOSES: readonly string[] = [...SEARCHES, "reset", "control", "intervention"];

export function projectIncident(id: "checkout" | "inventory" | "orders" | "holds", report: DiagnosisReport, smoke: SmokeEvidence): PublicIncident {
  const { run, body, evidence } = report;
  const what = `the ${id} report`;
  need(body?.schema === "rewind.diagnosis/1" && body.incident?.id === id, `${what} is no diagnosis of that incident`);
  need(isIntact(report), `${what} was changed after it was written`);
  const smokeRunId = checkLive(what, run, body.provider, body.forks, smoke);
  need(body.outcome === "diagnosed" && body.problems.length === 0, `${what} did not reach a diagnosis`);
  const replays = evidence.counterfactuals;
  need(body.cleanedUp && evidence.cleanup.left.length === 0 && replays.every(({ cleanup }) => cleanup.left.length === 0), `${what} left something on the cluster`);
  need(body.isolation?.sourceUnchanged === true && body.isolation.bystanderUnchanged === true, `${what} does not show that its forks stayed apart`);
  const { ours, recording, said } = checkCode(what, body);
  const { search, captured, reset, timeline, claim } = body;
  need(search !== null && search.witness !== null && captured !== null && reset !== null && timeline !== null, `${what} is not complete`);
  need(claim === "global-minimum" || claim === "1-minimal", `${what} has no minimal witness`);

  const { events } = recording;
  const known = events.map((event) => event.id);
  /** Ids of events only, in the order of the recording. */
  const part = (ids: readonly string[]): string[] => {
    const kept = known.filter((each) => ids.includes(each));
    need(kept.length === ids.length && kept.every((each, index) => each === ids[index]), `${what} names a selection that is no part of the trace`);
    return kept;
  };

  const answers = answersOf(replays.filter(({ purpose }) => SEARCHES.includes(purpose)), part, said("reason"), what);
  const answered = new Map(answers.map((each) => [each.kept.join(" "), each]));
  const witness = part(search.witness);
  const deletions = search.oneMinimal.deletions.map(({ event, kept }) => {
    const left = part(kept);
    const answer = answered.get(left.join(" ")) ?? raise(`${what} has no replay for a deletion it names`);
    need(witness.includes(event) && !left.includes(event), `${what} names a deletion that is none`);
    return { event, kept: left, verdict: answer.verdict, replays: answer.replays };
  });
  // The claims, counted again from the replays and not taken from the summary.
  const again = (answer: Answer | undefined) => answer !== undefined && answer.replays >= body.settings.confirmRuns;
  const whole = answered.get(witness.join(" "));
  need(again(whole) && whole?.verdict === "reproduces", `${what} does not show that its witness fails`);
  need(deletions.map(({ event }) => event).join(" ") === witness.join(" ") && deletions.every((each) => again(answered.get(each.kept.join(" "))) && ["clean", "invalid", "other-failure"].includes(each.verdict)), `${what} does not show that every event of its witness is needed`);
  const { confidence, confirmRuns } = body.settings;
  need(confidence === undefined || confidence === "strict", `${what} has a confidence that is not known here`);
  const strict = confidence === "strict";
  const shorter = countShorter(recording, witness.length, answered, strict ? confirmRuns : 1);
  if (claim === "global-minimum") {
    // `evaluated` counts what was asked, which is more than what is shorter once the exact search itself finds the witness. A strict report has the count for each length.
    const counted = strict ? (search.exact?.lengths ?? []).reduce((sum, { ruledOut }) => sum + ruledOut, 0) : search.exact?.evaluated;
    need(shorter.replayed === shorter.possible && shorter.failed === 0 && search.exact?.globalMinimum === true && counted === shorter.possible && search.exact.unresolved.length === 0, `${what} claims a smallest witness that its replays do not show`);
  }

  const outcome = ({ verdict, reason }: { verdict: Verdict; reason: string | null }, skipped: readonly string[] = []) => ({ verdict: verdictOf(verdict), reason: reason === null ? null : said("reason")(reason), skipped: part(skipped) });
  const passes = ({ pass, reproduces, error }: RehearsalResult): RehearsalOutcome => {
    need(error === null, `${what} has a repair whose test did not finish`);
    return { pass: pass === true, reproduces: reproduces === true };
  };
  need(body.interventions.map((each) => each.id).join(" ") === ours.interventions.map((each) => each.id).join(" "), `${what} tried other repairs than this repository has`);
  const repairs = body.interventions.map((tried, index) => {
    const repair = ours.interventions[index]!;
    need(sha256(patched(ours.app, repair)) === tried.patchedSha256, `${what} tried another version of a repair than this repository has`);
    const checks = { witness: passes(tried.witness), recorded: passes(tried.recorded), ordinary: passes(tried.ordinary), cleanRoom: passes(tried.cleanRoom) };
    const { verdict } = tried;
    need(verdict === "fixes" || verdict === "does-not-fix" || verdict === "regression", `${what} has a repair without an answer`);
    need(verdict === verdictFrom(checks), `${what} has a repair whose verdict does not follow from its tests`);
    return { id: repair.id, title: repair.title, hypothesis: repair.hypothesis, verdict, checks };
  });
  // That each replay had a fork of its own, and that enough of them agree on every repair as well, is counted by the same code that `verify` uses.
  const counted = strict ? recount(report) : null;
  need(counted === null || (counted.rehearsals !== null && counted.unfounded.length === 0), `${what} claims what its replays do not show, each on a fork of its own`);

  const tally = (values: readonly string[], allowed: readonly string[]) => {
    need(values.every((value) => allowed.includes(value)), `${what} has a replay of an unknown kind`);
    return Object.fromEntries(allowed.map((each) => [each, values.filter((value) => value === each).length]));
  };
  return {
    id: ours.id,
    title: recording.title,
    synthetic: true,
    origin: originOf(run, report.digest, smokeRunId),
    seed: recording.seed,
    failure: { invariant: recording.failure.invariant, subject: recording.failure.subject, found: recording.failure.found },
    events: events.map(({ id: event, action, deps, args }) => ({ id: event, action, about: Object.values(args).join(" "), needs: [...deps] })),
    suspended: captured.suspended.map(said("task")),
    claim,
    witness,
    reductions: search.reductions.map(({ to }) => part(to)),
    deletions,
    shorter,
    ...(counted === null ? {} : {
      confirmations: count(confirmRuns, "how many replays had to agree"),
      rehearsals: { asked: count(counted.rehearsals!.asked, "tests"), shown: count(counted.rehearsals!.shown, "tests"), replays: count(counted.rehearsals!.replays, "replays") },
    }),
    steps: timeline.map(({ id: event, applied, notes }) => {
      need(witness.includes(event) && applied, `${what} has a step that is not of its witness`);
      return { id: event, notes: notes.map(said("note")) };
    }),
    answers,
    freshStart: { strict: outcome(reset.strict), lenient: outcome(reset.lenient, reset.lenient.skipped), recorded: outcome(reset.recorded, reset.recorded.skipped) },
    repairs,
    replays: {
      total: replays.length,
      byPurpose: tally(replays.map(({ purpose }) => purpose), PURPOSES),
      byVerdict: tally(replays.map(({ verdict }) => verdict), VERDICTS),
      mostAtOnce: count(evidence.mostBranchesAtOnce, "how many forks there were at once"),
    },
    cleanup: { removed: evidence.cleanup.removed.length, left: evidence.cleanup.left.length },
    isolation: { sourceUnchanged: true, bystanderUnchanged: true },
  };
}

/** As the diagnosis does it, from what its four tests showed. */
function verdictFrom({ witness, recorded, ordinary, cleanRoom }: Readonly<Record<"witness" | "recorded" | "ordinary" | "cleanRoom", RehearsalOutcome>>) {
  if (witness.reproduces || recorded.reproduces) return "does-not-fix";
  if (!witness.pass || !recorded.pass || !ordinary.pass) return "regression";
  return cleanRoom.pass ? "fixes" : "does-not-fix";
}

/** One answer for each selection. Replays that disagree give none, and a replay from another beginning is refused. */
function answersOf(rows: readonly Counterfactual[], part: (ids: readonly string[]) => string[], reasonOf: (text: string) => string, what: string): Answer[] {
  const found = new Map<string, Counterfactual[]>();
  for (const row of rows) {
    need(row.startedAsCaptured === true, `${what} has a search replay that did not start from the captured moment`);
    const key = part(row.kept).join(" ");
    found.set(key, [...(found.get(key) ?? []), row]);
  }
  return [...found.values()]
    .map((same): Answer => {
      const [first] = same as [Counterfactual];
      const agreed = same.every(({ verdict, fingerprint }) => verdict === first.verdict && fingerprint === first.fingerprint);
      return { kept: [...first.kept], verdict: agreed ? verdictOf(first.verdict) : "inconclusive", replays: same.length, reason: agreed && first.reason !== null ? reasonOf(first.reason) : null };
    })
    // An order that follows from the selections alone, and not from which replay came back first.
    .sort((a, b) => a.kept.length - b.kept.length || byCodeUnit(a.kept.join(" "), b.kept.join(" ")));
}

function countShorter(trace: Trace, length: number, answered: ReadonlyMap<string, Answer>, least: number) {
  const { events } = trace;
  const dependencies = new Dependencies(events);
  const found = { possible: 0, replayed: 0, failed: 0 };
  const visit = (from: number, chosen: readonly number[]): void => {
    if (dependencies.admits(chosen)) {
      const answer = answered.get(chosen.map((index) => events[index]!.id).join(" "));
      found.possible++;
      if (answer !== undefined && answer.verdict !== "inconclusive" && answer.replays >= least) found.replayed++;
      if (answer?.verdict === "reproduces") found.failed++;
    }
    if (chosen.length < length - 1) for (let next = from; next < events.length; next++) visit(next + 1, [...chosen, next]);
  };
  visit(0, []);
  return found;
}

/** What the captured moment has to be, value for value. All of it is the fixtures' own, and none of it is taken from a report. */
const MOMENTS = {
  orders: {
    "request-under-way": [{ key: "order:O-101:stock-read", task: "order O-101" }],
    "stock-it-has-read": [{ gate: "order:O-101:stock-read", task: "order O-101", seen: { MUG: 12, VASE: 1 } }],
    "transaction-is-open": { "shop-1": "idle in transaction", "shop-2": "idle" },
    "its-last-statement": "SELECT sku, available FROM stock WHERE sku = ANY ($1) ORDER BY sku",
    "nothing-of-it-is-written": ["O-100"],
    stock: { BOWL: 5, MUG: 12, PLATE: 8, VASE: 1 },
  },
  holds: {
    "request-under-way": [{ key: "order:H-201:card", task: "checkout H-201" }],
    "card-is-being-checked": [{ gate: "order:H-201:card", task: "checkout H-201", seen: { order: "H-201", status: "pending" } }],
    "the-last-one-is-held": [{ order_id: "H-201", sku: "LAMP", quantity: 1 }],
    "no-transaction-is-open": { "shop-1": "idle", "shop-2": "idle" },
    "on-hand": { DESK: 6, LAMP: 1, RUG: 1, SHELF: 4 },
    invariants: [],
  },
} as const;
const MARKS = { application: /^application\./, postgres: /^postgres\./, first: /^shop-1\./, second: /^shop-2\./ };

/** What both cases on PostgreSQL have to show: the moment, that every fork went on from it, and tests that can tell. `projectIncident` has checked the report before. */
function onPostgres(id: keyof typeof MOMENTS, report: DiagnosisReport): { continuity: PublicContinuity; unrepaired: PublicControls } {
  const what = `the ${id} report`;
  const { captured, unrepaired } = report.body;
  need(isIntact(report) && report.body.incident.id === id && captured !== null && unrepaired !== null, `${what} is not complete`);
  const { said } = checkCode(what, report.body);
  const moment: Readonly<Record<string, unknown>> = MOMENTS[id];
  need(captured.checks.map((each) => each.id).join() === Object.keys(moment).join(), `${what} was captured at another moment`);
  for (const { id: name, pass, expected, actual } of captured.checks) {
    const due = canonicalJson(moment[name]);
    need(pass && canonicalJson(expected) === due && canonicalJson(actual) === due, `${what} was captured at another moment`);
  }
  const names = (captured.continuity ?? []).map(said("continuity"));
  const of = (form: RegExp): number => names.filter((name) => form.test(name)).length;
  const carried = carriedOn(report);
  const [application, postgres, first, second] = [of(MARKS.application), of(MARKS.postgres), of(MARKS.first), of(MARKS.second)];
  need(carried !== null && carried.forks > 0 && carried.same === carried.forks, `${what} has a fork that does not carry on what was captured`);
  need(new Set(names).size === names.length && names.length === carried.marks && application + postgres + first + second === carried.marks && [application, postgres, first, second].every((each) => each > 0), `${what} has marks of something else`);
  const passes = ({ pass, reproduces, error }: RehearsalResult): RehearsalOutcome => {
    need(error === null, `${what} has a test that did not finish`);
    return { pass: pass === true, reproduces: reproduces === true };
  };
  const shown = { witness: passes(unrepaired.witness), ordinary: passes(unrepaired.ordinary), cleanRoom: passes(unrepaired.cleanRoom) };
  need(unrepaired.sound && !shown.witness.pass && shown.witness.reproduces && shown.ordinary.pass && !shown.cleanRoom.pass, `${what} does not show that its tests tell the broken program from a good one`);
  return { continuity: { marks: carried.marks, forks: carried.forks, same: carried.same, of: { application, postgres, connections: [first, second] } }, unrepaired: shown };
}

/**
 * All that a digest of conclusions covers, without two things. Each version has an agent of its own beside the application. And from
 * version 7 on a report says how often it asked for each answer, which the ones before had no words for. Everything else has to be the same.
 */
function conclusions({ body }: DiagnosisReport): string {
  const { settings: _settings, incident, search, reset, unrepaired, interventions, ...rest } = body;
  const often = new Set(["runs"]), counted = new Set(["missing", "lengths"]);
  const without = (value: object, names: ReadonlySet<string>) => Object.fromEntries(Object.entries(value).filter(([name]) => !names.has(name)));
  /** Each result in an object, and what is no result as it is. */
  const once = (results: object) => Object.fromEntries(Object.entries(results).map(([name, each]) => [name, typeof each === "object" && each !== null && !Array.isArray(each) ? without(each, often) : each]));
  return canonicalJson({
    ...rest, incident: { ...incident, guestSha256: "" },
    search: search === null ? null : { ...search, exact: search.exact === null ? null : without(search.exact, counted) },
    reset: reset === null ? null : once(reset), unrepaired: unrepaired === null ? null : once(unrepaired), interventions: interventions.map(once),
  });
}

/** The second whole diagnosis by the same code. It has to be another run, with nothing in its conclusions that differs. */
export function projectAgain(report: DiagnosisReport, again: DiagnosisReport, smoke: SmokeEvidence): PublicPostgres["again"] {
  const what = "the second orders report";
  // All that is asked of the first is asked of it too.
  const { origin, replays, cleanup } = projectIncident("orders", again, smoke);
  const { continuity: { forks, same } } = onPostgres("orders", again);
  need(again.digest === report.digest, `${what} came to other conclusions than the first`);
  need(again.run.id !== report.run.id, `${what} is the first one again`);
  return { origin, forks, same, replays: replays.total, cleanup };
}

/** The part of `orders` that the other cases have not. */
export function projectPostgres(report: DiagnosisReport, again: PublicPostgres["again"], earlier: readonly (readonly [name: "ordersH" | "ordersC" | "ordersA", report: DiagnosisReport])[]): PublicPostgres {
  const { continuity, unrepaired } = onPostgres("orders", report);
  const before = earlier.map(([name, each]) => {
    const { run, body } = each;
    const theirs = carriedOn(each);
    need(isIntact(each) && body.provider.live && body.provider.kind === "virtax" && isReviewedGuest("orders", body.incident.guestSha256), "an earlier diagnosis of orders was changed after it was written, or is not live");
    need(conclusions(each) === conclusions(report) && theirs !== null && theirs.same === theirs.forks, "an earlier diagnosis of orders came to other conclusions");
    return { version: runOf(name).version, commit: runOf(name).commit, runId: runId(run.id), startedAt: instant(run.startedAt), forks: theirs.forks, same: theirs.same };
  });
  const moment = MOMENTS.orders;
  return { moment: { open: "shop-1", idle: "shop-2", statement: moment["its-last-statement"], read: moment["stock-it-has-read"][0].seen, written: moment["nothing-of-it-is-written"] }, continuity, unrepaired, again, before };
}

/** The part of `holds` that the other cases have not. */
export function projectHolds(report: DiagnosisReport, upstream: PublicUpstream): PublicHolds {
  const shown = onPostgres("holds", report);
  const { "the-last-one-is-held": [held], "on-hand": onHand, "no-transaction-is-open": sessions } = MOMENTS.holds;
  return { moment: { order: held.order_id, sku: held.sku, held: held.quantity, onHand, transactionsOpen: Object.values(sessions).filter((state) => state !== "idle").length }, ...shown, upstream };
}

const UPSTREAM = join(import.meta.dirname, "../upstream/woocommerce-70974/result.json");
export const ISSUE = "https://github.com/woocommerce/woocommerce/issues/70974";
/** What scripts/upstream/woocommerce-70974/check.ts writes, as far as it is read here. It is a file of this repository and no report of RewindLens. */
export interface UpstreamResult {
  readonly schema: string;
  readonly issue: string;
  readonly versions: { readonly woocommerce: string };
  readonly rounds: readonly { readonly gate: string; readonly reached: boolean; readonly second: { readonly http: number }; readonly orders: readonly string[]; readonly stock: number }[];
}
/** Counts the rounds itself. One that came out in any other way than the guide says is not shown as if it had. */
export function projectUpstream({ schema, issue, versions, rounds }: UpstreamResult): PublicUpstream {
  const what = "the check on WooCommerce";
  need(schema === "rewindlens.upstream-check/1" && issue === ISSUE && /^\d+\.\d+\.\d+$/.test(versions.woocommerce), `${what} is another one`);
  const at = (gate: string) => rounds.filter((round) => round.gate === gate);
  const [before, after] = [at("before"), at("after")];
  need(before.length > 0 && after.length > 0 && before.length + after.length === rounds.length && rounds.every(({ reached }) => reached === true), `${what} has a round that is none`);
  const secondRefused = before.filter(({ second, orders, stock }) => second.http === 409 && orders.length === 1 && stock === 0).length;
  const soldTwice = after.filter(({ second, orders, stock }) => second.http === 200 && orders.length === 2 && stock === -1).length;
  need(secondRefused === before.length && soldTwice === after.length, `${what} did not come out as it is told`);
  return { issue: ISSUE, version: versions.woocommerce, before: { rounds: before.length, secondRefused }, after: { rounds: after.length, soldTwice } };
}

/** A run of `reproduce`: it asks for nothing and for everything, and claims no more than what it saw. */
export function projectReproduction(report: DiagnosisReport, smoke: SmokeEvidence): PublicReproduction {
  const { run, body, evidence } = report;
  const what = "the report of the reproduction";
  need(body?.schema === "rewind.diagnosis/1" && body.incident?.id === "orders" && isIntact(report), `${what} was changed after it was written, or is none`);
  const smokeRunId = checkLive(what, run, body.provider, body.forks, smoke);
  const { recording } = checkCode(what, body);
  const rows = evidence.counterfactuals;
  const whole = recording.events.map(({ id }) => id).join(" ");
  const [nothing, everything] = [rows.filter(({ purpose }) => purpose === "baseline"), rows.filter(({ purpose }) => purpose === "confirm")];
  need(body.claim === "reproduces" && nothing.length >= 2 && everything.length >= 2 && nothing.length + everything.length === rows.length, `${what} has other replays than a reproduction`);
  need(nothing.every(({ kept, verdict }) => kept.length === 0 && verdict === "clean") && everything.every(({ kept, verdict }) => kept.join(" ") === whole && verdict === "reproduces"), `${what} does not show the failure, or shows it without any event`);
  const carried = carriedOn(report);
  need(carried !== null && carried.forks === rows.length && carried.same === carried.forks, `${what} has a fork that does not carry on what was captured`);
  need(body.cleanedUp && evidence.cleanup.left.length === 0 && rows.every(({ cleanup }) => cleanup.left.length === 0), `${what} left something on the cluster`);
  return {
    origin: originOf(run, report.digest, smokeRunId),
    clean: nothing.length,
    reproduces: everything.length,
    continuity: { marks: carried.marks, forks: carried.forks, same: carried.same },
    smoke: projectSmoke(smoke),
    cleanup: { removed: evidence.cleanup.removed.length, left: 0 },
  };
}

/** The figures are those of the documentation, by the same function, behind the gate for live runs that every other report here passes. */
export function projectPrepared(report: PreparedBenchmarkReport, smoke: SmokeEvidence): PublicPrepared {
  const what = "the report on the prepared disk";
  need(report.body?.schema === "rewind.prepared-benchmark/1", `${what} is none`);
  const { run, body } = report;
  const smokeRunId = checkLive(what, run, body.provider, body.forks, smoke);
  const { ours } = checkCode(what, body);
  const { pairs, figures, prepared, replays, parallel, workloads, outcome, cleanup } = benchmarkOf(report);
  need(outcome === "measured" && pairs !== null && figures !== null && prepared !== null && workloads.length === 1, `${what} gives no comparison`);
  need(cleanup.left === 0 && replays.asTheDiagnosis === replays.made, `${what} left something behind, or has a replay with another answer`);
  const { fork, restart } = prepared.eachReplayWithAllOfThatMs;
  return {
    origin: originOf(run, report.digest, smokeRunId),
    incident: ours.id,
    workload: workloads[0]!,
    unit: ours.workload!.unit,
    parallel,
    pairs,
    medianMs: { fork: figures.medianForkMs, restart: figures.medianRestartMs },
    medianOfPairRatios: figures.medianOfPairRatios,
    ratioOfMedians: figures.ratioOfMedians,
    pairsWonByFork: figures.pairsWonByFork,
    preparing: { ms: prepared.preparingMs, removingMs: prepared.removingMs, eachReplayMs: { fork, restart }, ratio: Math.round((restart / fork) * 100) / 100 },
    replays: { total: replays.made, asInDiagnosis: replays.asTheDiagnosis },
    smoke: projectSmoke(smoke),
    cleanup,
  };
}

export function projectSmoke({ body, digest: sealed }: SmokeEvidence): PublicSmoke {
  need(isSmoke(body?.schema) && digestOf(body) === sealed, "the smoke test's evidence was changed after it was written, or is none");
  need(body.cluster.live === true, "the smoke test was not made on a live cluster");
  need(body.outcome === "passed" && outcomeOf(body) === "passed" && Object.values(proofsFrom(body)).every((status) => status === "passed"), "the smoke test did not pass");
  // Which machine is which follows from the moments, so that no machine has to be named.
  const source = body.probes.find(({ moment }) => moment === "counted")?.machine;
  const changed = body.probes.find(({ moment }) => moment === "changed")?.machine;
  const reads = (moment: string, machine: (id: string) => boolean): number => {
    const probe = body.probes.find((each) => each.moment === moment && machine(each.machine));
    need(probe !== undefined, "the smoke test lacks a look inside a machine");
    return count(probe.found.service.counter, "a counter");
  };
  const isSource = (id: string) => id === source;
  const isChanged = (id: string) => id === changed;
  const isOther = (id: string) => id !== source && id !== changed;
  return {
    runId: runId(body.run.id),
    startedAt: instant(body.run.startedAt),
    sourceDigest: digest(sealed),
    proofs: { memory: "passed", disk: "passed", isolation: "passed", egress: "passed" },
    checksPassed: body.checks.filter(({ pass }) => pass).length,
    counters: {
      before: [reads("counted", isSource), reads("inherited", isChanged), reads("inherited", isOther)],
      after: [reads("after-fork-a-changed", isSource), reads("changed", isChanged), reads("after-fork-a-changed", isOther)],
    },
    cleanup: { removed: body.cleanup.removed.length, left: body.cleanup.left.length },
  };
}

export function projectBenchmark(report: BenchmarkReport, smoke: SmokeEvidence): PublicBenchmark {
  const { run, body, evidence } = report;
  const what = "the benchmark report";
  need(body?.schema === "rewind.benchmark/1" && isIntactBenchmark(report), `${what} was changed after it was written, or is none`);
  need(followsFromSamples(report), `${what} has figures that do not follow from its samples`);
  const smokeRunId = checkLive(what, run, body.provider, body.forks, smoke);
  const { samples, comparison, summary } = evidence;
  need(body.outcome === "measured" && body.equivalent && body.problems.length === 0 && comparison.withheld === null, `${what} gives no comparison`);
  need(body.cleanedUp && evidence.cleanup.left.length === 0 && samples.every(({ cleanup, problem, replays }) => problem === null && cleanup.left.length === 0 && replays.every((each) => each.cleanup.left.length === 0)), `${what} left something on the cluster, or has a sample with a problem`);
  const { ours, recording } = checkCode(what, body);
  need(comparison.workloads.length === 1 && body.plans.length === 1, `${what} is of more than one length of the warm-up`);
  const compared = comparison.workloads[0]!;
  const plan = body.plans[0]!;
  need(plan.workload !== null && plan.workload === compared.workload && plan.unit === ours.workload?.unit, `${what} does not say what its warm-up was`);
  const pairs = Array.from({ length: body.settings.pairs }, (_, index) => {
    const of = (arm: "fork" | "restart") => samples.find((each) => each.pair === index + 1 && each.arm === arm) ?? raise(`${what} lacks a sample`);
    const [fork, restart] = [of("fork"), of("restart")];
    need(fork.first !== restart.first, `${what} has a pair in which nobody went first`);
    return { forkMs: millis(fork.totalMs, "a sample"), restartMs: millis(restart.totalMs, "a sample"), first: fork.first ? ("fork" as const) : ("restart" as const) };
  });
  need(samples.length === pairs.length * 2 && compared.pairs === pairs.length, `${what} has more samples than pairs`);
  const arm = (name: "fork" | "restart") => summary.find((each) => each.arm === name) ?? raise(`${what} lacks an arm`);
  const replays = samples.flatMap((sample) => sample.replays);
  const removed = evidence.planning.removed + evidence.cleanup.removed.length + samples.reduce((sum, sample) => sum + sample.cleanup.removed.length, 0) + replays.reduce((sum, each) => sum + each.cleanup.removed.length, 0);
  return {
    origin: originOf(run, report.digest, smokeRunId),
    incident: ours.id,
    title: recording.title,
    events: recording.events.length,
    selections: plan.selections.length,
    workload: count(plan.workload, "the length of the warm-up"),
    unit: ours.workload!.unit,
    parallel: count(body.settings.parallel, "how many replays there were at once"),
    mostMachinesAtOnce: { fork: count(arm("fork").mostMachinesAtOnce, "machines at once"), restart: count(arm("restart").mostMachinesAtOnce, "machines at once") },
    pairs,
    medianMs: { fork: millis(compared.medianForkMs, "a median"), restart: millis(compared.medianRestartMs, "a median") },
    eachReplayMs: {
      fork: millis(arm("fork").stages.fork?.median, "a median"),
      restartStart: millis(arm("restart").stages.start?.median, "a median"),
      restartImageDisk: millis(arm("restart").operations["image-disk"]?.median, "a median"),
      restartWarmUp: millis(arm("restart").stages.warmUp?.median, "a median"),
    },
    restartOverFork: Math.round(millis(compared.restartOverFork, "a ratio") * 100) / 100,
    pairsWonByFork: count(compared.pairsWonByFork, "pairs won"),
    replays: { total: replays.length, asInDiagnosis: replays.filter(({ asPlanned }) => asPlanned).length },
    cleanup: { removed: count(removed, "what was removed"), left: 0 },
  };
}
