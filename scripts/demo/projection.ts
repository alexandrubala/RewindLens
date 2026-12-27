// Turns private reports of live runs into the little that the public demo may show.
//
// Nothing is copied and then cleaned: every field is written here by name, and what is not named does not get out. A
// report counts only when its digests fit, when it was made on a live cluster with a smoke test behind it, and when its
// claims can be counted again from its own replays. Titles and other prose come from this repository, after the report
// was seen to be about the very same trace, application and repairs. What comes out is no signed proof of anything.
import { isIntactBenchmark, followsFromSamples, type BenchmarkReport } from "../../src/benchmark/report.ts";
import type { Counterfactual, RehearsalResult } from "../../src/causal/diagnosis.ts";
import { isIntact, type DiagnosisReport } from "../../src/causal/report.ts";
import type { Verdict } from "../../src/causal/search.ts";
import { Dependencies, type Trace } from "../../src/causal/trace.ts";
import { byCodeUnit, canonicalJson, digestOf, sha256 } from "../../src/core/canonical.ts";
import { isReviewed } from "../../src/evidence/known.ts";
import type { RunInfo } from "../../src/experiment/report.ts";
import { patched, readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { outcomeOf, proofsFrom, type SmokeEvidence } from "../../src/live/smoke.ts";

export const SCHEMA = "rewind.public-projection/1";
export const NOTICE =
  "Derived from recorded live Virtax runs; no microVM executing in browser; raw private report not embedded; projection is not original signed proof";

/** A report that must not be shown, or cannot be. The message never quotes the report. */
export class Refused extends Error {}

const need: (holds: boolean, otherwise: string) => asserts holds = (holds, otherwise) => {
  if (!holds) throw new Refused(otherwise);
};

const matching = (form: RegExp, what: string) => (value: unknown): string => {
  need(typeof value === "string" && form.test(value), `${what} does not have the expected form`);
  return value;
};
const runId = matching(/^\d{8}T\d{6}Z-[0-9a-f]{8}$/, "a run id");
const instant = matching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/, "a time");
const digest = matching(/^[0-9a-f]{64}$/, "a digest");
/** What the synthetic applications say about an event: words, order numbers and amounts. */
const sentence = matching(/^[A-Za-z0-9][A-Za-z0-9 ,:#-]{0,119}$/, "a sentence of the replay");
const count = (value: unknown, what: string): number => {
  need(Number.isSafeInteger(value) && (value as number) >= 0, `${what} is not a whole number`);
  return value as number;
};
const millis = (value: unknown, what: string): number => {
  need(typeof value === "number" && Number.isFinite(value) && value >= 0, `${what} is not a time`);
  return value;
};
const VERDICTS: readonly Verdict[] = ["reproduces", "clean", "other-failure", "invalid", "inconclusive"];
const verdictOf = (value: unknown): Verdict => VERDICTS.find((each) => each === value) ?? raise("a verdict is not one of the known ones");
function raise(why: string): never {
  throw new Refused(why);
}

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

export interface Projection {
  readonly schema: typeof SCHEMA;
  readonly notice: typeof NOTICE;
  readonly incidents: readonly PublicIncident[];
  readonly smoke: PublicSmoke;
  readonly benchmark: PublicBenchmark;
}

export interface Sources {
  readonly checkout: DiagnosisReport;
  readonly inventory: DiagnosisReport;
  readonly smoke: SmokeEvidence;
  readonly benchmark: BenchmarkReport;
  readonly benchmarkSmoke: SmokeEvidence;
}

export function project({ checkout, inventory, smoke, benchmark, benchmarkSmoke }: Sources): Projection {
  return {
    schema: SCHEMA,
    notice: NOTICE,
    incidents: [projectIncident("checkout", checkout, smoke), projectIncident("inventory", inventory, smoke)],
    smoke: projectSmoke(smoke),
    benchmark: projectBenchmark(benchmark, benchmarkSmoke),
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
  need(isReviewed(ours.id), `${what} is about a fixture that was changed since it was read for the public`);
  need(canonicalJson(trace) === canonicalJson(recording) && sha256(ours.app) === incident.appSha256, `${what} was made from another trace or application than this repository has`);
  return { ours, recording };
}

const SEARCHES: readonly string[] = ["baseline", "confirm", "reduce", "recheck", "exact"];
const PURPOSES: readonly string[] = [...SEARCHES, "reset", "control", "intervention"];

export function projectIncident(id: "checkout" | "inventory", report: DiagnosisReport, smoke: SmokeEvidence): PublicIncident {
  const { run, body, evidence } = report;
  const what = `the ${id} report`;
  need(body?.schema === "rewind.diagnosis/1" && body.incident?.id === id, `${what} is no diagnosis of that incident`);
  need(isIntact(report), `${what} was changed after it was written`);
  const smokeRunId = checkLive(what, run, body.provider, body.forks, smoke);
  need(body.outcome === "diagnosed" && body.problems.length === 0, `${what} did not reach a diagnosis`);
  const replays = evidence.counterfactuals;
  need(body.cleanedUp && evidence.cleanup.left.length === 0 && replays.every(({ cleanup }) => cleanup.left.length === 0), `${what} left something on the cluster`);
  need(body.isolation?.sourceUnchanged === true && body.isolation.bystanderUnchanged === true, `${what} does not show that its forks stayed apart`);
  const { ours, recording } = checkCode(what, body);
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

  const answers = answersOf(replays.filter(({ purpose }) => SEARCHES.includes(purpose)), part, what);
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
  const shorter = countShorter(recording, witness.length, answered);
  if (claim === "global-minimum") {
    need(shorter.replayed === shorter.possible && shorter.failed === 0 && search.exact?.globalMinimum === true && search.exact.evaluated === shorter.possible && search.exact.unresolved.length === 0, `${what} claims a smallest witness that its replays do not show`);
  }

  const outcome = ({ verdict, reason }: { verdict: Verdict; reason: string | null }, skipped: readonly string[] = []) => ({ verdict: verdictOf(verdict), reason: reason === null ? null : sentence(reason), skipped: part(skipped) });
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
    need((verdict === "fixes") === Object.values(checks).every(({ pass }) => pass), `${what} has a repair whose verdict does not follow from its tests`);
    return { id: repair.id, title: repair.title, hypothesis: repair.hypothesis, verdict, checks };
  });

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
    suspended: captured.suspended.map(sentence),
    claim,
    witness,
    reductions: search.reductions.map(({ to }) => part(to)),
    deletions,
    shorter,
    steps: timeline.map(({ id: event, applied, notes }) => {
      need(witness.includes(event) && applied, `${what} has a step that is not of its witness`);
      return { id: event, notes: notes.map(sentence) };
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

/** One answer for each selection. Replays that disagree give none, and a replay from another beginning is refused. */
function answersOf(rows: readonly Counterfactual[], part: (ids: readonly string[]) => string[], what: string): Answer[] {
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
      return { kept: [...first.kept], verdict: agreed ? verdictOf(first.verdict) : "inconclusive", replays: same.length, reason: agreed && first.reason !== null ? sentence(first.reason) : null };
    })
    // An order that follows from the selections alone, and not from which replay came back first.
    .sort((a, b) => a.kept.length - b.kept.length || byCodeUnit(a.kept.join(" "), b.kept.join(" ")));
}

function countShorter(trace: Trace, length: number, answered: ReadonlyMap<string, Answer>) {
  const { events } = trace;
  const dependencies = new Dependencies(events);
  const found = { possible: 0, replayed: 0, failed: 0 };
  const visit = (from: number, chosen: readonly number[]): void => {
    if (dependencies.admits(chosen)) {
      const answer = answered.get(chosen.map((index) => events[index]!.id).join(" "));
      found.possible++;
      if (answer !== undefined && answer.verdict !== "inconclusive") found.replayed++;
      if (answer?.verdict === "reproduces") found.failed++;
    }
    if (chosen.length < length - 1) for (let next = from; next < events.length; next++) visit(next + 1, [...chosen, next]);
  };
  visit(0, []);
  return found;
}

export function projectSmoke({ body, digest: sealed }: SmokeEvidence): PublicSmoke {
  need(body?.schema === "forklab.smoke/1" && digestOf(body) === sealed, "the smoke test's evidence was changed after it was written, or is none");
  need(body.cluster.live === true, "the smoke test was not made on a live cluster");
  need(body.outcome === "passed" && outcomeOf(body) === "passed" && Object.values(proofsFrom(body.checks)).every((status) => status === "passed"), "the smoke test did not pass");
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
