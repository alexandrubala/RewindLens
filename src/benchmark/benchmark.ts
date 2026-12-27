import { digestOf, sha256 } from "../core/canonical.ts";
import { Deadline } from "../core/deadline.ts";
import { mapLimit } from "../core/pool.ts";
import { onTape, type Emit } from "../experiment/events.ts";
import type { Incident } from "../incidents/incident.ts";
import type { CleanupReceipt, ProviderInfo } from "../providers/provider.ts";
import type { Timing } from "../providers/virtax/virtax-run.ts";
import { adapterOf, tasksAdapter } from "../causal/adapter.ts";
import { withinTime } from "../causal/bounded-lab.ts";
import { assertContinues, classify, diagnose, heldAfter, type Counterfactual, type DiagnosisBody, type Held } from "../causal/diagnosis.ts";
import { fingerprintOf, replay, type Branch, type CapturedPoint, type Lab } from "../causal/lab.ts";
import type { Verdict } from "../causal/search.ts";
import type { Trace } from "../causal/trace.ts";
import { compare, summarize, type Comparison, type Summary } from "./summary.ts";
import { ARMS, type Arm, type MeasuredReplay, type Sample, type Stage } from "./sample.ts";
import { MEDIAN_FROM, P95_FROM, tenth } from "./statistics.ts";

/** Makes labs, one for each sample, so that a sample pays for all of its own setup and cleanup. */
export interface LabSource {
  readonly info: ProviderInfo;
  readonly forks: Lab["forks"];
  /** `timed` hears of the single operations inside a stage, from a provider that measures them. */
  open(timed?: (timing: Timing) => void): Lab;
}

/** A part of the trace, and what it showed in the diagnosis before anything was measured. */
export interface Selection {
  readonly kept: readonly string[];
  readonly verdict: Verdict;
  readonly fingerprint: string;
}

export interface WorkloadPlan {
  /** How much the warm-up does, or null where that cannot be chosen. */
  readonly workload: number | null;
  readonly unit: string | null;
  /**
   * The digest of the whole diagnosis behind this plan, with nothing left out: no repairs, at most 400 replays, and as its
   * time limit the benchmark's own `maxMs` as declared. So a diagnosis with these settings gives it again.
   */
  readonly diagnosisDigest: string;
  readonly capturedFingerprint: string;
  readonly selections: readonly Selection[];
}

export interface BenchmarkBody {
  readonly schema: "rewind.benchmark/1";
  readonly provider: ProviderInfo;
  readonly forks: Lab["forks"];
  readonly incident: DiagnosisBody["incident"];
  readonly trace: Trace;
  readonly settings: { readonly pairs: number; readonly parallel: number; readonly maxMs: number; readonly medianFrom: number; readonly p95From: number };
  readonly plans: readonly WorkloadPlan[];
  /** Every replay of both arms in every sample gave the verdict and the observation of the diagnosis. */
  readonly equivalent: boolean;
  readonly outcome: "measured" | "inconclusive";
  readonly problems: readonly string[];
  readonly cleanedUp: boolean;
}

/** All that was measured, and what follows from it. */
export interface BenchmarkEvidence {
  readonly samples: readonly Sample[];
  readonly summary: readonly Summary[];
  readonly comparison: Comparison;
  /** What was removed while planning, and what the last look at the provider found. */
  readonly planning: { readonly removed: number };
  readonly cleanup: CleanupReceipt;
}

export interface BenchmarkOptions {
  readonly source: LabSource;
  readonly incident: Incident;
  readonly trace: Trace;
  /** Lengths of the warm-up to measure. Null stands for the incident's own. */
  readonly workloads: readonly (number | null)[];
  readonly pairs: number;
  readonly parallel: number;
  /** For all of it, planning included. Checked before each pair, and before each replay while planning. */
  readonly maxMs: number;
  readonly execTimeoutMs: number;
  readonly emit: Emit;
  readonly signal?: AbortSignal;
  /** Where the time began before this, or the labs know of its end too. Else it begins here. */
  readonly deadline?: Deadline;
}

/** How much longer than `--time` the pair under way may take. One arm without the other would be of no use, and neither is one that hangs. */
export const overtimeOf = (maxMs: number): number => Math.min(maxMs, 60_000);

/**
 * Measures how long the same questions take on forks of a warm machine and on machines started anew. First a diagnosis
 * finds the questions and their answers. Then both arms answer them again and again, in pairs that take turns in going
 * first, each on a lab of its own. Never rejects for what happens along the way. That is in the result.
 */
export async function benchmark(options: BenchmarkOptions): Promise<{ body: BenchmarkBody; evidence: BenchmarkEvidence }> {
  const { source, trace, pairs, parallel, maxMs, execTimeoutMs } = options;
  const tape = onTape(options.emit);
  const { emit } = tape;
  const problems: string[] = [];
  const plans: WorkloadPlan[] = [];
  const samples: Sample[] = [];
  let planned = 0;
  let cleanup: CleanupReceipt = { removed: [], left: [] };
  /** Trips when something could not be removed. Going on would let it pile up, and slow down whatever is measured next. */
  const leak = new AbortController();
  const signal = AbortSignal.any([...(options.signal === undefined ? [] : [options.signal]), leak.signal, tape.signal]);
  const sized = options.workloads.map((size) => {
    if (size === null) return { size, unit: null, incident: options.incident };
    const { workload } = options.incident;
    if (workload === undefined) throw new Error(`the warm-up of ${options.incident.id} has no length to choose`);
    return { size, unit: workload.unit, incident: workload.at(size) };
  });

  /** For all of it. The pair that is under way then may be finished, which takes no longer than the overtime. */
  const deadline = options.deadline ?? new Deadline(maxMs, { overtimeMs: overtimeOf(maxMs) });
  /**
   * Ends the planning when the time is used up. A diagnosis is never told how much is left: its limit is one of its settings,
   * those are in its digest, and what is left differs from run to run.
   */
  const planningOver = new AbortController();
  const tooLate = () => planningOver.abort(new Error(`the time limit of ${maxMs} ms ended it while planning`));
  deadline.over.addEventListener("abort", tooLate, { once: true });
  emit("benchmark.started", { incident: options.incident.id, workloads: [...options.workloads], pairs, parallel });
  try {
    for (const { size, unit, incident } of sized) {
      const plan = await planFor(size, unit, incident);
      plans.push(plan);
      emit("benchmark.planned", { workload: size, selections: plan.selections.length, diagnosisDigest: plan.diagnosisDigest });
    }
    for (let pair = 0; pair < pairs; pair++) {
      // Every length once in each round, so that whatever drifts on this computer or cluster reaches all of them.
      for (const [index, { incident }] of sized.entries()) {
        signal.throwIfAborted();
        if (deadline.isOver()) throw new Error(`the time limit of ${maxMs} ms ended it after ${countOf(samples.length)}`);
        const order = (pair + index) % 2 === 0 ? ARMS : ARMS.toReversed();
        for (const arm of order) {
          signal.throwIfAborted();
          deadline.ended.throwIfAborted();
          const sample = await measure(arm, pair + 1, arm === order[0], plans[index]!, incident);
          samples.push(sample);
          emit("sample.finished", sample);
          if (sample.problem !== null) problems.push(`${arm}, pair ${pair + 1}${sample.workload === null ? "" : `, ${sample.workload} ${unit(index)}`}: ${sample.problem}`);
        }
      }
    }
  } catch (error) {
    problems.push(messageOf(error));
    emit("run.failed", { message: messageOf(error) });
  } finally {
    deadline.over.removeEventListener("abort", tooLate);
    if (options.deadline === undefined) deadline.stop();
    // By label where there are labels, so this also finds what a sample lost track of.
    cleanup = await withinTime(source.open(), deadline).cleanup().catch(notCleaned);
    emit("cleanup.finished", cleanup);
  }

  const lost = samples.flatMap((sample) => [...sample.cleanup.left, ...sample.replays.flatMap((each) => each.cleanup.left)]);
  if (lost.length > 0 || cleanup.left.length > 0) problems.push("something could not be removed when it should have been");
  const complete = samples.length === pairs * sized.length * ARMS.length;
  const equivalent = complete && samples.every(({ replays, workload }) => replays.length === planOf(workload).selections.length && replays.every(({ asPlanned }) => asPlanned));
  const conclude = (): BenchmarkBody => {
    const lost = tape.problem();
    const unique = [...new Set(lost === null ? problems : [...problems, lost])];
    return {
      schema: "rewind.benchmark/1",
      provider: source.info,
      forks: source.forks,
      incident: {
        id: options.incident.id,
        title: options.incident.title,
        synthetic: options.incident.synthetic === true && trace.synthetic !== false,
        appSha256: sha256(options.incident.app),
        oracleSha256: options.incident.oracleSha256,
        guestSha256: adapterOf(options.incident).sha256,
        ...(adapterOf(options.incident).id === tasksAdapter.id ? {} : { adapter: adapterOf(options.incident).id }),
      },
      trace,
      settings: { pairs, parallel, maxMs, medianFrom: MEDIAN_FROM, p95From: P95_FROM },
      plans,
      equivalent,
      outcome: unique.length === 0 && equivalent ? "measured" : "inconclusive",
      problems: unique,
      cleanedUp: cleanup.left.length === 0,
    };
  };
  emit("benchmark.finished", { outcome: conclude().outcome, digest: digestOf(conclude()) });
  // Once more, since the last event can be the one that is lost.
  const body = conclude();
  const summary = summarize(samples);
  const comparison = compare(samples, body);
  return { body, evidence: { samples, summary, comparison, planning: { removed: planned }, cleanup } };

  function planOf(workload: number | null): WorkloadPlan {
    return plans.find((plan) => plan.workload === workload)!;
  }

  function unit(index: number): string {
    return sized[index]!.unit ?? "";
  }

  /**
   * The questions a diagnosis asks on its way from the full trace to the witness, and every deletion from the witness.
   * They follow from its conclusions, and not from how many replays ran at once, so they are the same each time.
   */
  async function planFor(size: number | null, unit: string | null, incident: Incident): Promise<WorkloadPlan> {
    // By the clock too, since a timer can be late.
    if (deadline.isOver()) tooLate();
    const planning = AbortSignal.any([signal, planningOver.signal]);
    planning.throwIfAborted();
    const { body: found, evidence } = await diagnose({
      lab: source.open(),
      incident: { ...incident, interventions: [] },
      trace,
      emit,
      concurrency: parallel,
      maxRuns: 400,
      maxMs,
      execTimeoutMs,
      exact: false,
      signal: planning,
      within: deadline,
    });
    planned += evidence.cleanup.removed.length;
    if (evidence.cleanup.left.length > 0) leak.abort(new Error(`planning could not remove everything: ${evidence.cleanup.left[0]!.why}`));
    if (found.outcome !== "diagnosed") throw new Error(`there is nothing to measure without a diagnosis: ${found.problems.join("; ")}`);
    const { reductions, oneMinimal } = found.search!;
    const asked = [[], trace.events.map(({ id }) => id), ...reductions.map(({ to }) => to), ...oneMinimal.deletions.map(({ kept }) => kept)];
    const distinct = [...new Map(asked.map((kept) => [kept.join(), kept])).values()];
    return {
      workload: size,
      unit,
      diagnosisDigest: digestOf(found),
      capturedFingerprint: found.captured!.fingerprint,
      selections: distinct.map((kept) => {
        const { verdict, fingerprint } = evidence.counterfactuals.find((each) => isAnswer(each) && each.kept.join() === kept.join())!;
        return { kept, verdict, fingerprint: fingerprint! };
      }),
    };
  }

  async function measure(arm: Arm, pair: number, first: boolean, plan: WorkloadPlan, incident: Incident): Promise<Sample> {
    const operations: Timing[] = [];
    const replays: MeasuredReplay[] = [];
    const once: Partial<Record<Stage, number>> = {};
    let sourceInstance: string | null = null;
    let problem: string | null = null;
    let machines = 0;
    let most = 0;
    const opened = (count: number) => (most = Math.max(most, (machines += count)));
    const warmUp = { seed: trace.seed, events: incident.warmUp, patch: null, onInapplicable: "stop" } as const;

    /** Leads a machine to the state of the capture, and makes sure that it is that state. */
    const warm = async (branch: Branch): Promise<Held> => {
      const warmed = await replay(lab, branch, warmUp, execTimeoutMs);
      const held = heldAfter(warmed);
      if (warmed.crash !== null || warmed.steps.some(({ applied }) => !applied)) throw new Error(`${branch.name} could not be warmed up`);
      if (held.fingerprint !== plan.capturedFingerprint) throw new Error(`${branch.name} was warmed up to another state than the one that was diagnosed`);
      return held;
    };

    const began = performance.now();
    const lab = withinTime(source.open((timing) => operations.push(timing)), deadline);
    try {
      let from: { point: CapturedPoint; held: Held } | null = null;
      if (arm === "fork") {
        opened(1);
        const branch = await timed(once, "start", () => lab.start("source", incident.app));
        const held = await timed(once, "warmUp", () => warm(branch));
        sourceInstance = held.instance;
        from = { held, point: await timed(once, "capture", () => lab.capture(branch, "before-incident")) };
      }
      const answered = await mapLimit(plan.selections, parallel, (selection, index) => ask(from, selection, index), signal);
      if (answered.includes(undefined)) problem = "it was stopped before every selection was replayed";
    } catch (error) {
      problem = messageOf(error);
    }
    const receipt = await timed(once, "cleanup", () => lab.cleanup().catch(notCleaned));
    const totalMs = tenth(performance.now() - began);
    if (receipt.left.length > 0) leak.abort(new Error(`a sample left something behind, so nothing more was measured: ${receipt.left[0]!.why}`));
    replays.sort((a, b) => a.selection - b.selection);
    const odd = replays.find(({ asPlanned }) => !asPlanned);
    if (odd !== undefined) problem ??= `without a stable answer there is nothing to time: ${plan.selections[odd.selection]!.kept.join(" ") || "no event"} gave ${odd.verdict}${odd.reason === null ? "" : ` (${odd.reason})`}`;
    return { workload: plan.workload, pair, arm, first, totalMs, ms: once, sourceInstance, replays, operations, mostMachinesAtOnce: most, cleanup: receipt, problem };

    /** One selection on a machine of its own, which is removed before the next takes its place, as in a diagnosis. */
    async function ask(from: { point: CapturedPoint; held: Held } | null, { kept, verdict, fingerprint }: Selection, index: number): Promise<true> {
      const name = `${arm}-${index + 1}`;
      const ms: Partial<Record<Stage, number>> = {};
      let branch: Branch | undefined;
      let instance: string | null = null;
      let seen: { verdict: Verdict; reason: string | null; fingerprint: string | null };
      opened(1);
      try {
        let held: Held;
        if (from === null) {
          const started = (branch = await timed(ms, "start", () => lab.start(name, incident.app)));
          held = await timed(ms, "warmUp", () => warm(started));
        } else {
          const { point } = from;
          held = from.held;
          branch = await timed(ms, "fork", () => lab.fork(point, name));
        }
        const on = branch;
        const events = trace.events.filter(({ id }) => kept.includes(id));
        const replayed = await timed(ms, "replay", () => replay(lab, on, { seed: trace.seed, events, patch: null, onInapplicable: "stop" }, execTimeoutMs));
        instance = replayed.instance;
        if (from !== null) assertContinues(lab, held, replayed);
        else if (fingerprintOf(replayed.before) !== held.fingerprint || instance !== held.instance) throw new Error("the machine changed between its warm-up and its replay");
        seen = classify(incident, trace.failure, replayed).attempt;
      } catch (error) {
        seen = { verdict: "inconclusive", reason: messageOf(error), fingerprint: null };
      }
      const receipt = await timed(ms, "release", () => lab.release(name).catch(notCleaned));
      machines--;
      if (receipt.left.length > 0) leak.abort(new Error(`${name} could not be removed, so nothing more was measured: ${receipt.left[0]!.why}`));
      const asPlanned = seen.verdict === verdict && seen.fingerprint === fingerprint;
      replays.push({ selection: index, ...seen, asPlanned, branch: { name, id: branch?.id ?? null, disk: branch?.disk ?? null }, instance, ms, cleanup: receipt });
      return true;
    }
  }
}

/** A replay of the search itself. The others did not start from the capture, or had another purpose. */
const isAnswer = ({ purpose, fingerprint }: Counterfactual) => fingerprint !== null && purpose !== "reset" && purpose !== "control" && purpose !== "intervention";

async function timed<Result>(into: Partial<Record<Stage, number>>, stage: Stage, work: () => Promise<Result>): Promise<Result> {
  const started = performance.now();
  try {
    return await work();
  } finally {
    into[stage] = tenth(performance.now() - started);
  }
}

const notCleaned = (error: unknown): CleanupReceipt => ({ removed: [], left: [{ id: "unknown", why: messageOf(error) }] });
const countOf = (count: number) => `${count} ${count === 1 ? "sample" : "samples"}`;
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
