import { byCodeUnit, canonicalJson, digestOf, sha256 } from "../core/canonical.ts";
import { Deadline } from "../core/deadline.ts";
import { mapLimit } from "../core/pool.ts";
import { onTape, type Emit } from "../experiment/events.ts";
import type { Check } from "../experiment/subject.ts";
import { patched, type Continuity, type Incident, type Intervention, type Observation } from "../incidents/incident.ts";
import type { CleanupReceipt, ProviderInfo } from "../providers/provider.ts";
import { assertFits, tasksAdapter } from "./adapter.ts";
import { withinTime } from "./bounded-lab.ts";
import { fingerprintOf, replay, type Branch, type CapturedPoint, type Lab, type Replayed, type ReplayedStep } from "./lab.ts";
import { CONFIRMATIONS, search, type Attempt, type Confidence, type Phase, type SearchResult, type Verdict } from "./search.ts";
import type { Failure, Trace, TraceEvent } from "./trace.ts";

/** One replay: what was left out, what it showed, where it ran, and that nothing of it is left. */
export interface Counterfactual {
  readonly run: number;
  readonly purpose: Phase | "reset" | "intervention" | "control";
  readonly removed: readonly string[];
  readonly kept: readonly string[];
  readonly verdict: Verdict;
  readonly reason: string | null;
  /** Every invariant found broken, by the raw books and out here. Null when there were no books to judge. */
  readonly broken: readonly Failure[] | null;
  readonly seed: number;
  readonly branch: { readonly name: string; readonly id: string | null; readonly disk: string | null };
  readonly instance: string | null;
  /** Whether the branch started from exactly the captured state. */
  readonly startedAsCaptured: boolean | null;
  /** Digest of the branch's continuity before its replay, from an application that has one to show. Equal to the source's in a fork of memory. */
  readonly continuity?: string;
  readonly fingerprint: string | null;
  /** By this computer's clock, one sample each. Null for a step that was not reached. */
  readonly ms: { readonly fork: number | null; readonly replay: number | null; readonly release: number | null };
  readonly cleanup: CleanupReceipt;
}

export interface ResetResult {
  /** A new process that was never warmed up. */
  readonly strict: { readonly verdict: Verdict; readonly reason: string | null };
  /** The same, leaving out what cannot happen there. */
  readonly lenient: { readonly verdict: Verdict; readonly reason: string | null; readonly skipped: readonly string[] };
  /** The whole recording there, again leaving out what cannot happen. */
  readonly recorded: { readonly verdict: Verdict; readonly reason: string | null; readonly skipped: readonly string[] };
}

export interface RehearsalResult {
  readonly pass: boolean;
  /** Whether the declared failure itself happened. Other things can be wrong without it. */
  readonly reproduces: boolean;
  readonly failedChecks: readonly Check[];
  /** Events that could not happen any more, which a repair may well cause. */
  readonly skipped: readonly string[];
  readonly error: string | null;
}

export interface InterventionResult {
  readonly id: string;
  readonly title: string;
  readonly hypothesis: string;
  readonly provenance: Intervention["provenance"] | "none";
  readonly patchedSha256: string;
  readonly verdict: "fixes" | "does-not-fix" | "regression" | "inconclusive";
  readonly witness: RehearsalResult;
  readonly recorded: RehearsalResult;
  readonly ordinary: RehearsalResult;
  /** On a freshly started application, as an ordinary test would. Alone it proves nothing about the captured state. */
  readonly cleanRoom: RehearsalResult;
}

export interface DiagnosisBody {
  readonly schema: "rewind.diagnosis/1";
  readonly provider: ProviderInfo;
  readonly forks: Lab["forks"];
  readonly incident: { readonly id: string; readonly title: string; readonly synthetic: boolean; readonly appSha256: string; readonly oracleSha256: string; readonly guestSha256: string; readonly adapter?: string };
  readonly trace: Trace;
  readonly captured: { readonly fingerprint: string; readonly suspended: readonly string[]; readonly checks: readonly Check[]; readonly continuity?: readonly string[] } | null;
  /** `confidence` stands only in an exact diagnosis whose shorter traces were confirmed like every other claim. Reports up to version 6 have none: they replayed those once. */
  readonly settings: { readonly confirmRuns: number; readonly maxRuns: number; readonly maxMs: number; readonly exact: boolean; readonly confidence?: "strict" };
  readonly search: Omit<SearchResult, "runs" | "charged" | "remembered"> | null;
  /** The strongest thing that was shown of the witness. */
  readonly claim: "global-minimum" | "1-minimal" | "reproduces" | "none";
  /** What the application did, event by event, when only the witness was replayed. */
  readonly timeline: readonly ReplayedStep[] | null;
  readonly reset: ResetResult | null;
  readonly unrepaired: { readonly sound: boolean; readonly witness: RehearsalResult; readonly ordinary: RehearsalResult; readonly cleanRoom: RehearsalResult } | null;
  readonly interventions: readonly InterventionResult[];
  readonly isolation: { readonly sourceUnchanged: boolean; readonly bystanderUnchanged: boolean } | null;
  readonly outcome: "diagnosed" | "not-reproduced" | "inconclusive";
  readonly problems: readonly string[];
  readonly cleanedUp: boolean;
}

/** What differs from run to run, and is no part of the conclusions' digest. */
export interface DiagnosisEvidence {
  readonly sourceInstance: string | null;
  /** What a fork of memory has to have in common with the source, such as when its transaction began. The names are in the conclusions. */
  readonly sourceContinuity?: Continuity;
  readonly counterfactuals: readonly Counterfactual[];
  readonly remembered: number;
  /**
   * Replays that the search's budget was charged with, in an order that is the same at any concurrency. Reports from before
   * that have no such number: where the budget ended their search, the place depended on how many replays ran at once.
   */
  readonly charged?: number;
  /** Fresh starts and repairs that were tried, which have a limit of their own. Earlier reports do not say it. */
  readonly rehearsals?: number;
  readonly mostBranchesAtOnce: number;
  readonly cleanup: CleanupReceipt;
}

export interface DiagnosisOptions {
  readonly lab: Lab;
  readonly incident: Incident;
  readonly trace: Trace;
  readonly emit: Emit;
  readonly concurrency: number;
  readonly maxRuns: number;
  /** For all of it. What runs then is ended, nothing new is begun, and everything is removed, which has a time of its own. */
  readonly maxMs: number;
  /** The end of what this diagnosis is a part of, which a lab may know of too. It is no setting, and in no digest. */
  readonly within?: Deadline;
  /** For the fresh starts and the repairs together, apart from the budget of the search. */
  readonly maxRehearsals?: number;
  readonly execTimeoutMs: number;
  readonly exact: boolean;
  /** Agreeing replays behind each claim, every one on a fork of its own. */
  readonly confirmRuns?: number;
  /** Strict unless a report from before that is made again. */
  readonly confidence?: Confidence;
  readonly signal?: AbortSignal;
}

/** No incident here takes more than a few dozen. It keeps one with very many repairs from going on for as long as there is time. */
const MOST_REHEARSALS = 200;
const isRehearsal = ({ purpose }: Pick<Counterfactual, "purpose">): boolean => purpose === "reset" || purpose === "control" || purpose === "intervention";

export const GUEST_SHA256 = tasksAdapter.sha256;

/**
 * Warms the application up, captures it before the incident, and asks one question of one fork after another: does the
 * failure still happen without these events? Never rejects for what happens along the way. That is in the result.
 */
export async function diagnose(options: DiagnosisOptions): Promise<{ body: DiagnosisBody; evidence: DiagnosisEvidence }> {
  const { incident, trace, concurrency, execTimeoutMs, confirmRuns = CONFIRMATIONS.least, confidence = "strict", maxRehearsals = MOST_REHEARSALS } = options;
  const tape = onTape(options.emit);
  const { emit } = tape;
  if (trace.incident !== incident.id) throw new Error(`the trace is of ${trace.incident} and not of ${incident.id}`);
  const adapter = assertFits(options.lab, incident, [...incident.warmUp, ...trace.events, ...incident.ordinary.events, ...incident.cleanRoom.events]);
  /** One limit for the search and for all that follows it. */
  const deadline = new Deadline(options.maxMs, { within: options.within });
  const lab = withinTime(options.lab, deadline);
  const byId = new Map(trace.events.map((event) => [event.id, event]));
  const counterfactuals: Counterfactual[] = [];
  const problems: string[] = [];
  const removed: string[] = [];
  let captured: DiagnosisBody["captured"] = null;
  let sourceInstance: string | null = null;
  let sourceContinuity: Continuity | undefined;
  let found: SearchResult | null = null;
  let timeline: DiagnosisBody["timeline"] = null;
  let reset: ResetResult | null = null;
  let unrepaired: DiagnosisBody["unrepaired"] = null;
  let interventions: InterventionResult[] = [];
  let isolation: DiagnosisBody["isolation"] = null;
  let cleanup: CleanupReceipt = { removed: [], left: [] };
  let atOnce = 0;
  let mostAtOnce = 0;
  let count = 0;
  let rehearsals = 0;
  /** Every branch there was. Two replays on one and the same would be one witness heard twice, and confirm nothing. */
  const used = new Set<string>();

  /** Trips when a branch could not be removed. Going on would let them pile up on the cluster. */
  const leak = new AbortController();
  const signal = AbortSignal.any([...(options.signal === undefined ? [] : [options.signal]), leak.signal, tape.signal]);
  const look = { seed: trace.seed, events: [], patch: null, onInapplicable: "stop" } as const;

  /** Runs `work` on a branch of its own, and removes the branch before anything else goes on, whatever happened. */
  const onBranch = async (
    about: Pick<Counterfactual, "purpose" | "removed" | "kept">,
    open: (name: string) => Promise<Branch>,
    work: (branch: Branch) => Promise<{ replayed: Replayed; attempt: Attempt; broken: readonly Failure[] | null; startedAsCaptured: boolean | null }>,
  ): Promise<{ replayed: Replayed | null; attempt: Attempt }> => {
    signal.throwIfAborted();
    if (isRehearsal(about)) {
      if (rehearsals >= maxRehearsals) {
        // Said here, since what goes on without this one may be told in other words.
        problems.push(`the limit of ${maxRehearsals} rehearsals is used up`);
        throw new Error(problems.at(-1));
      }
      rehearsals++;
    }
    const run = ++count;
    const name = `${about.purpose}-${run}`;
    mostAtOnce = Math.max(mostAtOnce, ++atOnce);
    const ms: { fork: number | null; replay: number | null; release: number | null } = { fork: null, replay: null, release: null };
    let branch: Branch | undefined;
    let done: Awaited<ReturnType<typeof work>> | undefined;
    let attempt: Attempt;
    let started = performance.now();
    const lap = () => {
      const now = performance.now();
      const passed = Math.round((now - started) * 10) / 10;
      started = now;
      return passed;
    };
    try {
      branch = await open(name);
      ms.fork = lap();
      if (used.has(branch.id)) throw new Error("the branch is one that was used before, and not one of its own");
      used.add(branch.id);
      done = await work(branch);
      ms.replay = lap();
      attempt = done.attempt;
    } catch (error) {
      attempt = { verdict: "inconclusive", fingerprint: null, reason: messageOf(error) };
    }
    lap();
    const receipt = await lab.release(name).catch((error: unknown) => ({ removed: [], left: [{ id: name, why: messageOf(error) }] }));
    ms.release = lap();
    atOnce--;
    removed.push(...receipt.removed);
    const row: Counterfactual = {
      run,
      ...about,
      verdict: attempt.verdict,
      reason: attempt.reason,
      broken: done?.broken ?? null,
      seed: trace.seed,
      branch: { name, id: branch?.id ?? null, disk: branch?.disk ?? null },
      instance: done?.replayed.instance ?? null,
      startedAsCaptured: done?.startedAsCaptured ?? null,
      ...(done?.replayed.before.continuity === undefined ? {} : { continuity: digestOf(done.replayed.before.continuity) }),
      fingerprint: attempt.fingerprint,
      ms,
      cleanup: receipt,
    };
    counterfactuals.push(row);
    emit("counterfactual.finished", row, name);
    if (receipt.left.length > 0) leak.abort(new Error(`${name} could not be removed, so no more branches were made: ${receipt.left[0]!.why}`));
    return { replayed: done?.replayed ?? null, attempt };
  };

  const idsOf = (events: readonly TraceEvent[]) => events.map(({ id }) => id);
  const without = (kept: readonly string[]) => idsOf(trace.events).filter((id) => !kept.includes(id));

  emit("diagnosis.started", { incident: incident.id, events: trace.events.length, failure: trace.failure, seed: trace.seed, forks: lab.forks, concurrency });
  try {
    signal.throwIfAborted();
    const source = await lab.start("source", incident.app);
    emit("source.provisioned", { machine: source.id });
    const warmed = await replay(lab, source, { seed: trace.seed, events: incident.warmUp, patch: null, onInapplicable: "stop" }, execTimeoutMs);
    const stuck = warmed.steps.find((step) => !step.applied);
    if (warmed.crash !== null || stuck !== undefined) throw new Error(`the source could not be warmed up: ${warmed.crash ?? `${stuck!.id}: ${stuck!.why}`}`);
    const before = heldAfter(warmed);
    const checks = incident.warm(warmed.after);
    sourceInstance = warmed.instance;
    sourceContinuity = before.continuity;
    captured = {
      fingerprint: before.fingerprint,
      suspended: warmed.after.waiting.map(({ task }) => task),
      checks,
      ...(before.continuity === undefined ? {} : { continuity: Object.keys(before.continuity).sort(byCodeUnit) }),
    };
    emit("source.warmed", { branch: source.id, instance: warmed.instance, fingerprint: before.fingerprint, suspended: [...captured.suspended] });
    const cold = checks.filter(({ pass }) => !pass);
    if (cold.length > 0) throw new Error(`the source is not in the middle of what it should be: ${cold.map(({ id }) => id).join(", ")}`);

    signal.throwIfAborted();
    const point = await lab.capture(source, "before-incident");
    emit("point.captured", { point: point.id, of: source.id });
    signal.throwIfAborted();
    // Made first and left alone until the end: no other branch may ever show in it.
    const bystander = await lab.fork(point, "bystander");
    const bystanderThen = await replay(lab, bystander, look, execTimeoutMs);
    assertContinues(lab, before, bystanderThen);

    const last = new Map<string, Replayed>();
    found = await search({
      events: trace.events,
      concurrency,
      maxRuns: options.maxRuns,
      maxMs: options.maxMs,
      outOfTime: deadline.over,
      confirmRuns,
      confidence,
      exact: options.exact,
      signal,
      onReduced: (reduction) => emit("trace.reduced", reduction),
      evaluate: async (kept, { phase }) => {
        const events = kept.map((id) => byId.get(id)!);
        const { attempt, replayed } = await onBranch(
          { purpose: phase, removed: without(kept), kept },
          (name) => lab.fork(point, name),
          async (branch) => {
            const seen = await replay(lab, branch, { seed: trace.seed, events, patch: null, onInapplicable: "stop" }, execTimeoutMs);
            assertContinues(lab, before, seen);
            return { replayed: seen, startedAsCaptured: true, ...classify(incident, trace.failure, seen) };
          },
        );
        if (replayed !== null) last.set(kept.join(), replayed);
        return attempt;
      },
    });
    if (found.problem !== null) problems.push(found.problem);
    if (found.stopped !== null) problems.push(`the search ended early: ${found.stopped.why}`);
    // It was asked for, so not to know is no diagnosis, also when a lesser claim holds.
    else if (confidence === "strict" && found.exact !== null && found.oneMinimal.proven && !found.exact.globalMinimum) {
      problems.push(`whether a shorter trace gives the failure is not known: ${found.exact.unresolved.length} of them gave no answer to rely on`);
    }

    if (found.witness !== null && found.stopped === null) {
      const witness = found.witness.map((id) => byId.get(id)!);
      timeline = last.get(found.witness.join())?.steps ?? null;
      reset = await tryReset(witness);
      emit("reset.finished", reset);
      if (found.oneMinimal.proven) {
        unrepaired = await rehearseUnrepaired(point, before, witness);
        if (unrepaired.sound) interventions = await intervene(point, before, witness);
        else problems.push("the rehearsals do not tell the unrepaired application from a repaired one, so no intervention was judged");
      }
    }

    // Being told to stop leaves nothing to conclude, and may have ended the processes that would be asked.
    options.signal?.throwIfAborted();
    tape.signal.throwIfAborted();
    // The same when the time is up. A search that was ended by it has said so already.
    if (found.stopped?.by !== "time") {
      deadline.throwIfOver();
      const [sourceNow, bystanderNow] = [await replay(lab, source, look, execTimeoutMs), await replay(lab, bystander, look, execTimeoutMs)];
      const unchanged = (then: Replayed, now: Replayed) =>
        now.instance === then.instance && now.pid === then.pid && fingerprintOf(now.after) === fingerprintOf(then.after) && brokenOff(then.after.continuity, now.after.continuity).length === 0;
      isolation = { sourceUnchanged: unchanged(warmed, sourceNow), bystanderUnchanged: unchanged(bystanderThen, bystanderNow) };
      emit("isolation.checked", isolation);
      if (!isolation.sourceUnchanged) problems.push("the source changed while branches ran, so they were not isolated from it");
      if (!isolation.bystanderUnchanged) problems.push("a branch that was left alone changed, so branches are not isolated from each other");
    }
  } catch (error) {
    problems.push(messageOf(error));
    emit("run.failed", { message: messageOf(error) });
  } finally {
    deadline.stop();
    const receipt = await lab.cleanup().catch((error: unknown) => ({ removed: [], left: [{ id: "unknown", why: messageOf(error) }] }));
    cleanup = { removed: [...removed, ...receipt.removed], left: receipt.left };
    emit("cleanup.finished", cleanup);
  }
  if (leak.signal.aborted) problems.push(messageOf(leak.signal.reason));

  const claim: DiagnosisBody["claim"] =
    found?.witness == null ? "none" : found.exact?.globalMinimum ? "global-minimum" : found.oneMinimal.proven ? "1-minimal" : "reproduces";
  const conclude = (): DiagnosisBody => {
    const lost = tape.problem();
    const unique = [...new Set(lost === null ? problems : [...problems, lost])];
    // The full trace ran through, the same way each time, and did not give the failure. That is an answer too.
    const answered = found?.fullTrace === "clean" || found?.fullTrace === "other-failure" || found?.fullTrace === "invalid";
    const notReproduced = answered && unique.length === 1;
    const diagnosed = unique.length === 0 && (claim === "1-minimal" || claim === "global-minimum") && isolation !== null;
    if (!diagnosed && !notReproduced && unique.length === 0) unique.push(`the witness could not be shown to be 1-minimal: ${found?.oneMinimal.missing.join("; ") ?? "there is none"}`);
    return {
      schema: "rewind.diagnosis/1",
      provider: lab.info,
      forks: lab.forks,
      incident: {
        id: incident.id,
        title: incident.title,
        synthetic: incident.synthetic === true && trace.synthetic !== false,
        appSha256: sha256(incident.app),
        oracleSha256: incident.oracleSha256,
        guestSha256: adapter.sha256,
        // The first adapter goes without saying, as in every report from before there was a second one.
        ...(adapter.id === tasksAdapter.id ? {} : { adapter: adapter.id }),
      },
      trace,
      captured,
      settings: { confirmRuns, maxRuns: options.maxRuns, maxMs: options.maxMs, exact: options.exact, ...(options.exact && confidence === "strict" ? { confidence } : {}) },
      search: found === null ? null : conclusionsOf(found),
      claim,
      timeline,
      reset,
      unrepaired,
      interventions,
      isolation,
      outcome: diagnosed ? "diagnosed" : notReproduced ? "not-reproduced" : "inconclusive",
      problems: unique,
      cleanedUp: cleanup.left.length === 0,
    };
  };
  const body = conclude();
  emit("diagnosis.finished", { outcome: body.outcome, digest: digestOf(body) });
  // Once more, since the last event can be the one that is lost.
  return { body: conclude(), evidence: { sourceInstance, ...(sourceContinuity === undefined ? {} : { sourceContinuity }), counterfactuals, remembered: found?.remembered ?? 0, charged: found?.charged ?? 0, rehearsals, mostBranchesAtOnce: mostAtOnce, cleanup } };

  /** The witness, and then the whole recording, each on an application that was started just now and never warmed up. */
  async function tryReset(witness: readonly TraceEvent[]): Promise<ResetResult> {
    const attempt = async (events: readonly TraceEvent[], onInapplicable: "stop" | "skip") => {
      deadline.throwIfOver();
      const { replayed, attempt: shown } = await onBranch(
        { purpose: "reset", removed: without(idsOf(events)), kept: idsOf(events) },
        (name) => lab.start(name, incident.app),
        async (branch) => {
          const seen = await replay(lab, branch, { seed: trace.seed, events, patch: null, onInapplicable }, execTimeoutMs);
          return { replayed: seen, startedAsCaptured: false, ...classify(incident, trace.failure, seen, onInapplicable === "skip") };
        },
      );
      return { verdict: shown.verdict, reason: shown.reason, skipped: skippedIn(replayed) };
    };
    const { verdict, reason } = await attempt(witness, "stop");
    return { strict: { verdict, reason }, lenient: await attempt(witness, "skip"), recorded: await attempt(trace.events, "skip") };
  }

  /** Plays events on a fork, or on a fresh start when there is no point, and has the books judged out here. */
  async function rehearse(
    from: { point: CapturedPoint; before: Held } | null,
    purpose: "intervention" | "control",
    patch: string | null,
    events: readonly TraceEvent[],
    judge: (seen: Observation) => Check[],
  ): Promise<RehearsalResult> {
    let failedChecks: Check[] = [];
    const { attempt, replayed } = await onBranch(
      { purpose, removed: [], kept: idsOf(events) },
      (name) => (from === null ? lab.start(name, incident.app) : lab.fork(from.point, name)),
      async (branch) => {
        const seen = await replay(lab, branch, { seed: trace.seed, events, patch, onInapplicable: "skip" }, execTimeoutMs);
        if (from !== null) assertContinues(lab, from.before, seen);
        const shown = classify(incident, trace.failure, seen, true);
        if (shown.attempt.verdict !== "inconclusive") failedChecks = judge(seen.after).filter(({ pass }) => !pass);
        return { replayed: seen, startedAsCaptured: from !== null, ...shown };
      },
    );
    const error = attempt.verdict === "inconclusive" ? attempt.reason : null;
    return { pass: error === null && failedChecks.length === 0, reproduces: attempt.verdict === "reproduces", failedChecks, skipped: skippedIn(replayed), error };
  }

  function rehearseAll(point: CapturedPoint, before: Held, purpose: "intervention" | "control", patch: string | null, witness: readonly TraceEvent[]) {
    const from = { point, before };
    const holds = (seen: Observation): Check[] => {
      const broken = incident.judge(seen);
      return [{ id: "invariants", pass: broken.length === 0, expected: [], actual: broken }];
    };
    return [
      () => rehearse(from, purpose, patch, witness, holds),
      () => rehearse(from, purpose, patch, trace.events, incident.afterRepair),
      () => rehearse(from, purpose, patch, incident.ordinary.events, incident.ordinary.judge),
      () => rehearse(null, purpose, patch, incident.cleanRoom.events, incident.cleanRoom.judge),
    ] as const;
  }

  /** The rehearsals have to fail and pass where they should without any repair. Or they would prove nothing with one. */
  async function rehearseUnrepaired(point: CapturedPoint, before: Held, witness: readonly TraceEvent[]) {
    const [first, , third, fourth] = rehearseAll(point, before, "control", null, witness);
    const [failing, ordinary, cleanRoom] = await atMost([first, third, fourth]);
    const failsAsItShould = (result: RehearsalResult) => !result.pass && result.error === null;
    return { sound: failsAsItShould(failing!) && ordinary!.pass && failsAsItShould(cleanRoom!), witness: failing!, ordinary: ordinary!, cleanRoom: cleanRoom! };
  }

  async function intervene(point: CapturedPoint, before: Held, witness: readonly TraceEvent[]): Promise<InterventionResult[]> {
    const patches = incident.interventions.map((intervention) => patched(incident.app, intervention));
    const results = await atMost(patches.flatMap((patch) => [...rehearseAll(point, before, "intervention", patch, witness)]));
    return incident.interventions.map((intervention, index) => {
      const [first, recorded, ordinary, cleanRoom] = results.slice(index * 4, index * 4 + 4) as [RehearsalResult, RehearsalResult, RehearsalResult, RehearsalResult];
      const result: InterventionResult = {
        id: intervention.id,
        title: intervention.title,
        hypothesis: intervention.hypothesis,
        provenance: intervention.provenance,
        patchedSha256: sha256(patches[index]!),
        verdict: verdictOf(first, recorded, ordinary, cleanRoom),
        witness: first,
        recorded,
        ordinary,
        cleanRoom,
      };
      emit("intervention.judged", result);
      if (result.verdict === "inconclusive") {
        problems.push(`intervention ${result.id} could not be judged: ${[first, recorded, ordinary, cleanRoom].find(({ error }) => error !== null)?.error}`);
      }
      return result;
    });
  }

  async function atMost(work: readonly (() => Promise<RehearsalResult>)[]): Promise<RehearsalResult[]> {
    const notRun: RehearsalResult = { pass: false, reproduces: false, failedChecks: [], skipped: [], error: "it was not run" };
    // A rejection would leave the others running unattended, so each is turned into a result.
    const results = await mapLimit(work, concurrency, (each) => each().catch((error: unknown) => ({ ...notRun, error: messageOf(error) })), AbortSignal.any([signal, deadline.over]));
    // Some of them alone judge nothing. When the last one was done just in time, they are all there.
    if (results.includes(undefined)) deadline.throwIfOver();
    return results.map((result) => result ?? notRun);
  }
}

export interface Held {
  readonly instance: string;
  readonly pid: number;
  readonly fingerprint: string;
  readonly continuity: Continuity | undefined;
}

export const heldAfter = ({ instance, pid, after }: Replayed): Held => ({ instance, pid, fingerprint: fingerprintOf(after), continuity: after.continuity });

/** What was there and is not any more, or is another one now. */
function brokenOff(then: Continuity = {}, now: Continuity = {}): string[] {
  return [...new Set([...Object.keys(then), ...Object.keys(now)])].filter((name) => !Object.hasOwn(then, name) || !Object.hasOwn(now, name) || then[name] !== now[name]).sort(byCodeUnit);
}

/** A branch that is not the captured moment going on can say nothing about it, however its replay ends. */
export function assertContinues(lab: Lab, held: Held, seen: Replayed): void {
  if (fingerprintOf(seen.before) !== held.fingerprint) throw new Error("the branch did not start from the captured state");
  const same = seen.instance === held.instance;
  if (lab.forks === "memory" && !(same && seen.pid === held.pid)) throw new Error("the branch is not the captured process going on, but another one in the same state");
  if (lab.forks === "rebuilt" && same) throw new Error("the branch is the source itself and not one of its own");
  const lost = brokenOff(held.continuity, seen.before.continuity);
  if (lab.forks === "memory" && lost.length > 0) throw new Error(`the branch does not carry on what was captured: another ${lost.join(", ")}`);
}

/** What a replay shows, by the raw books and out here. An exception never shows anything. */
export function classify(incident: Incident, failure: Failure, seen: Replayed, mayLeaveOut = false): { attempt: Attempt; broken: readonly Failure[] | null } {
  if (seen.crash !== null) return { attempt: { verdict: "inconclusive", fingerprint: null, reason: `the application threw: ${seen.crash.split("\n")[0]}` }, broken: null };
  const fingerprint = digestOf({ after: fingerprintOf(seen.after), steps: seen.steps });
  const impossible = seen.steps.find((step) => !step.applied);
  if (impossible !== undefined && !mayLeaveOut) return { attempt: { verdict: "invalid", fingerprint, reason: `${impossible.id} cannot happen: ${impossible.why}` }, broken: null };
  const broken = incident.judge(seen.after);
  if (broken.some((each) => canonicalJson(each) === canonicalJson(failure))) return { attempt: { verdict: "reproduces", fingerprint, reason: null }, broken };
  if (broken.length === 0) return { attempt: { verdict: "clean", fingerprint, reason: null }, broken };
  return { attempt: { verdict: "other-failure", fingerprint, reason: broken.map(describeFailure).join(", ") }, broken };
}

/** How many replays it took depends on how many ran at once. What they showed does not. */
function conclusionsOf({ runs: _runs, charged: _charged, remembered: _remembered, ...conclusions }: SearchResult): NonNullable<DiagnosisBody["search"]> {
  return conclusions;
}

function verdictOf(witness: RehearsalResult, recorded: RehearsalResult, ordinary: RehearsalResult, cleanRoom: RehearsalResult): InterventionResult["verdict"] {
  if ([witness, recorded, ordinary, cleanRoom].some(({ error }) => error !== null)) return "inconclusive";
  if (witness.reproduces || recorded.reproduces) return "does-not-fix";
  // The failure is gone from the captured state. What else is wrong now, the repair has brought.
  if (!witness.pass || !recorded.pass || !ordinary.pass) return "regression";
  return cleanRoom.pass ? "fixes" : "does-not-fix";
}

/** The title never stands without this word on its data. It is a declaration, and no finding. */
export const titleOf = ({ trace, incident }: Pick<DiagnosisBody, "trace" | "incident">): string => `${trace.title} (${incident.synthetic === true ? "" : "not declared "}synthetic)`;

const skippedIn = (replayed: Replayed | null): string[] => (replayed?.steps ?? []).filter(({ applied }) => !applied).map(({ id }) => id);
export const describeFailure = ({ invariant, subject, found }: Failure): string => `${invariant} of ${subject}, found ${found}`;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
