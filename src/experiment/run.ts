import { randomUUID } from "node:crypto";
import { changedPaths, fileEntry, manifestOf, withFiles, type Manifest } from "../core/manifest.ts";
import { isUnder } from "../core/paths.ts";
import { mapLimit } from "../core/pool.ts";
import { problemOf, type CleanupReceipt, type ForkProvider, type Machine, type Point } from "../providers/provider.ts";
import { MOST_CANDIDATES, type Candidate } from "./candidate.ts";
import { onTape, type Emit } from "./events.ts";
import { digestOfBody, type CandidateReport, type ReportBody } from "./report.ts";
import type { Check, Step, Subject } from "./subject.ts";
import { judgeCandidate, judgeControl, type ScenarioResult } from "./verdict.ts";

export interface ExperimentOptions {
  readonly provider: ForkProvider;
  readonly subject: Subject;
  readonly candidates: readonly Candidate[];
  /** How many candidate branches may exist and work at once. The source is there beside them, and nothing else. */
  readonly maxParallel: number;
  readonly execTimeoutMs: number;
  readonly emit: Emit;
  /** Aborting starts no new branch, lets the running commands end, and still cleans up. */
  readonly signal?: AbortSignal;
}

/**
 * Brings the source to its incident, captures it, proves the incident on an unrepaired control branch, then judges each
 * candidate on a branch of its own, which is removed before the next takes its place. A branch that cannot be removed ends the
 * making of others, or a run could fill a cluster with what it fails to remove. Never rejects for what happens along the way: that is in the report, as a problem.
 */
export async function runExperiment(given: ExperimentOptions): Promise<{ body: ReportBody; cleanup: CleanupReceipt }> {
  const tape = onTape(given.emit);
  const options: ExperimentOptions = { ...given, emit: tape.emit };
  const { provider, subject, candidates, emit, maxParallel, signal } = options;
  if (new Set(candidates.map((candidate) => candidate.id)).size !== candidates.length) throw new Error("candidate ids must differ");
  if (!Number.isInteger(maxParallel) || maxParallel < 1) throw new RangeError("maxParallel must be a whole number of at least 1");
  if (candidates.length > MOST_CANDIDATES) throw new RangeError(`one run takes at most ${MOST_CANDIDATES} candidates, and not ${candidates.length}`);

  const problems: string[] = [];
  let baseline: ReportBody["baseline"] = null;
  let control: ReportBody["control"] = null;
  let judged: (CandidateReport | undefined)[] = [];
  let cleanup: CleanupReceipt = { removed: [], left: [] };
  const removed: string[] = [];
  const full = new AbortController();
  const release: Release = async (name, branch) => {
    const receipt = await provider.release(name).catch((error: unknown): CleanupReceipt => ({ removed: [], left: [{ id: name, why: messageOf(error) }] }));
    emit("branch.released", receipt, branch);
    removed.push(...receipt.removed);
    if (receipt.left.length === 0) return;
    problems.push(`branch ${branch} could not be removed when it was judged, so no other was begun: ${receipt.left.map(({ id, why }) => `${id}: ${why}`).join("; ")}`);
    full.abort(new Error("a branch could not be removed"));
  };

  emit("run.started", { subject: subject.id, candidates: candidates.map(({ id }) => id), maxParallel, provider: provider.info });
  try {
    tape.signal.throwIfAborted();
    const source = await provider.provision("source", subject.files);
    emit("source.provisioned", { machine: source.id });
    await reachIncident(options, source);
    const captured = await provider.evidence(source);
    emit("source.incident-reached", { fingerprint: captured.fingerprint });
    tape.signal.throwIfAborted();
    const point = await provider.capture(source, "incident");
    emit("point.captured", { point: point.id, of: source.id });

    tape.signal.throwIfAborted();
    let results: ScenarioResult[];
    try {
      results = await runScenarios(options, await forkOf(options, point, "control", captured), "control", captured);
    } finally {
      await release("control", "control");
    }
    const controlProblems = judgeControl(results);
    emit("control.judged", { reproduced: controlProblems.length === 0, problems: controlProblems }, "control");
    control = { reproduced: controlProblems.length === 0, scenarios: results };
    problems.push(...controlProblems);

    if (control.reproduced) {
      const stop = AbortSignal.any([tape.signal, full.signal, ...(signal === undefined ? [] : [signal])]);
      judged = await mapLimit(candidates, maxParallel, (candidate) => judgeOne(options, point, captured, candidate, release), stop);
    }

    tape.signal.throwIfAborted();
    full.signal.throwIfAborted();
    // The control and every candidate have run by now. A fork made this late still has to be the captured moment.
    const sourceUnchanged = (await provider.evidence(source)).fingerprint === captured.fingerprint;
    const late = await provider.evidence(await provider.fork(point, "recheck"));
    const lateForkMatches = late.fingerprint === captured.fingerprint;
    emit("baseline.rechecked", { sourceUnchanged, lateForkMatches });
    baseline = { fingerprint: captured.fingerprint, files: captured.entries.length, sourceUnchanged, lateForkMatches };
    if (!sourceUnchanged) problems.push("the source changed while branches ran, so they were not isolated from it");
    if (!lateForkMatches) problems.push("a fork made after the experiment differs from the captured baseline");
  } catch (error) {
    problems.push(messageOf(error));
    emit("run.failed", { message: messageOf(error) });
  } finally {
    const last = await provider.cleanup().catch((error: unknown): CleanupReceipt => ({ removed: [], left: [{ id: "unknown", why: messageOf(error) }] }));
    cleanup = { removed: [...new Set([...removed, ...last.removed])], left: last.left };
    emit("cleanup.finished", cleanup);
  }

  if (signal?.aborted) problems.push("the run was stopped before it finished");
  const reports = candidates.map((candidate, index) => judged[index] ?? unjudged(candidate, "not-run", "the experiment ended before this candidate ran"));
  for (const report of reports) {
    if (report.verdict === "error") problems.push(`candidate ${report.id}: ${report.reasons.join("; ")}`);
  }
  const conclude = (): ReportBody => {
    const lost = tape.problem();
    const all = lost === null || problems.includes(lost) ? problems : [...problems, lost];
    const conclusive = all.length === 0;
    return {
      schema: "forklab.report/1",
      provider: provider.info,
      subject: { id: subject.id, synthetic: subject.synthetic, sha256: fingerprintOf(subject) },
      oracle: { id: subject.oracle.id, sha256: subject.oracle.sha256 },
      baseline,
      control,
      candidates: reports,
      outcome: conclusive ? "conclusive" : "inconclusive",
      problems: all,
      // Without a sound baseline nothing is accepted, whatever one branch says.
      accepted: conclusive ? reports.filter((report) => report.verdict === "accepted").map((report) => report.id) : [],
      cleanedUp: cleanup.left.length === 0,
    };
  };
  const body = conclude();
  emit("run.finished", { outcome: body.outcome, accepted: body.accepted, digest: digestOfBody(body) });
  // Once more, since the last event can be the one that is lost.
  return { body: conclude(), cleanup };
}

/** Removes the machine of this name, which is that of this branch. Never rejects. */
type Release = (name: string, branch: string) => Promise<void>;

async function judgeOne(options: ExperimentOptions, point: Point, baseline: Manifest, candidate: Candidate, release: Release): Promise<CandidateReport> {
  const { provider, subject, emit } = options;
  const finish = (report: CandidateReport): CandidateReport => {
    emit("candidate.judged", { verdict: report.verdict, reasons: [...report.reasons] }, candidate.id);
    return report;
  };
  const outside = [...candidate.files.keys()].filter((path) => !isUnder(path, subject.editable));
  if (outside.length > 0) {
    return finish(unjudged(candidate, "invalid", `may only change ${subject.editable.join(", ")}, but changes ${outside.join(", ")}`, baseline));
  }
  const name = `candidate-${candidate.id}`;
  try {
    const machine = await forkOf(options, point, name, baseline, candidate.id);
    await provider.write(machine, candidate.files);
    emit("candidate.patched", { files: [...candidate.files.keys()], provenance: candidate.provenance.kind }, candidate.id);
    const scenarios = await runScenarios(options, machine, candidate.id, baseline);
    const after = await provider.evidence(machine);

    const tampered = changedPaths(withFiles(baseline, candidate.files), after, subject.runtimeState);
    const judgement =
      tampered.length > 0
        ? { verdict: "invalid" as const, reasons: [`changed files at run time that it may not: ${tampered.join(", ")}`] }
        : judgeCandidate(scenarios);
    return finish({
      ...describe(candidate, baseline),
      ...judgement,
      scenarios,
      evidence: { before: baseline.fingerprint, after: after.fingerprint, changed: changedPaths(baseline, after) },
    });
  } catch (error) {
    return finish(unjudged(candidate, "error", messageOf(error), baseline));
  } finally {
    await release(name, candidate.id);
  }
}

async function forkOf({ provider, emit }: ExperimentOptions, point: Point, name: string, baseline: Manifest, branch = name): Promise<Machine> {
  const machine = await provider.fork(point, name);
  const { fingerprint } = await provider.evidence(machine);
  const matchesBaseline = fingerprint === baseline.fingerprint;
  emit("branch.forked", { machine: machine.id, fingerprint, matchesBaseline }, branch);
  if (!matchesBaseline) throw new Error(`branch ${branch} did not start from the captured baseline`);
  return machine;
}

async function reachIncident(options: ExperimentOptions, source: Machine): Promise<void> {
  const { subject, provider } = options;
  const { checks, error } = await runStep(options, source, subject.incident, await provider.evidence(source));
  const wrong = checks.filter((check) => !check.pass).map((check) => check.id);
  if (error !== undefined || wrong.length > 0) throw new Error(`the source did not reach the incident: ${error ?? wrong.join(", ")}`);
}

async function runScenarios(options: ExperimentOptions, machine: Machine, branch: string, baseline: Manifest): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  for (const scenario of options.subject.oracle.scenarios) {
    const { checks, error, durationMs, stderr } = await runStep(options, machine, scenario, baseline);
    const result: ScenarioResult = {
      id: scenario.id,
      kind: scenario.kind,
      title: scenario.title,
      outcome: error !== undefined ? "error" : checks.every((check) => check.pass) ? "pass" : "fail",
      checks,
      ...(error === undefined ? {} : { error }),
    };
    results.push(result);
    options.emit("scenario.finished", { result, durationMs, stderr: stderr.slice(0, 2000) }, branch);
    // Nothing after an error can save the branch, and each further timeout would cost its full length.
    if (error !== undefined) break;
  }
  return results;
}

async function runStep(
  { provider, execTimeoutMs, signal }: ExperimentOptions,
  machine: Machine,
  step: Step,
  baseline: Manifest,
): Promise<{ checks: Check[]; error?: string; durationMs: number; stderr: string }> {
  const nonce = randomUUID();
  const started = performance.now();
  const ran = await provider.exec(machine, { command: step.command, input: step.input(nonce), timeoutMs: execTimeoutMs });
  const rest = { durationMs: Math.round(performance.now() - started), stderr: ran.stderr };
  // Ctrl-C in a terminal reaches the commands too. That is the user's doing, and no fault of the candidate's.
  if (ran.code === null && signal?.aborted) throw new Error("the run was stopped while a command was running");
  if (ran.timedOut) return { checks: [], error: `no answer within ${execTimeoutMs} ms`, ...rest };
  if (ran.code !== null && ran.code !== 0) return { checks: [], error: `the command ended with exit code ${ran.code}`, ...rest };
  const problem = problemOf(ran, execTimeoutMs);
  if (problem !== null) return { checks: [], error: `the command ${problem}`, ...rest };
  try {
    return { checks: step.judge(ran.stdout, { nonce, baseline }), ...rest };
  } catch (error) {
    return { checks: [], error: messageOf(error), ...rest };
  }
}

function describe(candidate: Candidate, baseline?: Manifest): Pick<CandidateReport, "id" | "title" | "hypothesis" | "provenance" | "patch"> {
  const patch = [...candidate.files].map(([path, bytes]) => ({
    path,
    before: baseline?.entries.find((entry) => entry.path === path)?.sha256 ?? null,
    after: fileEntry(path, bytes).sha256,
  }));
  const { id, title, hypothesis, provenance } = candidate;
  return { id, title, hypothesis, provenance, patch };
}

function unjudged(candidate: Candidate, verdict: "invalid" | "error" | "not-run", reason: string, baseline?: Manifest): CandidateReport {
  return { ...describe(candidate, baseline), verdict, reasons: [reason], scenarios: [], evidence: null };
}

function fingerprintOf(subject: Subject): string {
  return manifestOf([...subject.files].map(([path, bytes]) => fileEntry(path, bytes))).fingerprint;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
