import { closeSync, openSync } from "node:fs";
import { writeAll } from "../core/write-all.ts";
import type { CleanupReceipt, ProviderInfo } from "../providers/provider.ts";
import type { Provenance } from "./candidate.ts";
import type { ScenarioResult, Verdict } from "./verdict.ts";
import type { Inventory } from "../live/capture-policy.ts";
import type { SmokeCheck } from "../live/smoke.ts";
import type { PreparedDisk } from "../benchmark/prepared.ts";
import type { Sample } from "../benchmark/sample.ts";
import type { Counterfactual, InterventionResult, ResetResult } from "../causal/diagnosis.ts";
import type { Reduction } from "../causal/search.ts";
import type { Failure } from "../causal/trace.ts";
import type { AttemptRecord, CallRecord } from "../providers/virtax/calls.ts";
import type { Room } from "../providers/virtax/capacity.ts";
import type { StorageSeen } from "../providers/virtax/storage.ts";
import type { ResolvedImage, Resource, Timing } from "../providers/virtax/virtax-run.ts";

/** What each event type carries. Adding a type here is all it takes to emit it. */
export interface EventData {
  "run.started": { subject: string; candidates: string[]; maxParallel: number; provider: ProviderInfo };
  "source.provisioned": { machine: string };
  "source.incident-reached": { fingerprint: string };
  "point.captured": { point: string; of: string };
  "branch.forked": { machine: string; fingerprint: string; matchesBaseline: boolean };
  "candidate.patched": { files: string[]; provenance: Provenance["kind"] };
  "scenario.finished": { result: ScenarioResult; durationMs: number; stderr: string };
  "control.judged": { reproduced: boolean; problems: string[] };
  "candidate.judged": { verdict: Verdict; reasons: string[] };
  /** A branch that has been judged makes room for the next. */
  "branch.released": CleanupReceipt;
  "baseline.rechecked": { sourceUnchanged: boolean; lateForkMatches: boolean };
  "cleanup.finished": CleanupReceipt;
  "run.failed": { message: string };
  /** From Virtax only: what was made on the cluster, how long it took, and why a machine is not running yet. */
  "capture.inventory": Inventory;
  /** What the workers said of themselves before anything was made. */
  "capacity.checked": Room;
  "resource.created": Resource & { label: string };
  "operation.timed": Timing;
  "image.resolved": ResolvedImage;
  "machine.waiting": { machine: string; why: string };
  /** A call to the cluster that failed or had to be asked again, also one that the run then got over. */
  "call.problem": CallRecord;
  /** Each attempt of such a call, and how long nothing was done after it. */
  "call.attempt": AttemptRecord;
  /** What the cluster says of disks, points and drives, with null for what it does not say. */
  "storage.seen": StorageSeen;
  "smoke.started": { image: string; build: string; label: string };
  "check.finished": SmokeCheck;
  "smoke.finished": { outcome: "passed" | "failed" | "inconclusive"; digest: string };
  /** From a diagnosis. */
  "diagnosis.started": { incident: string; events: number; failure: Failure; seed: number; forks: "memory" | "rebuilt"; concurrency: number };
  "source.warmed": { branch: string; instance: string; fingerprint: string; suspended: string[] };
  "counterfactual.finished": Counterfactual;
  "trace.reduced": Reduction;
  "reset.finished": ResetResult;
  "intervention.judged": InterventionResult;
  "isolation.checked": { sourceUnchanged: boolean; bystanderUnchanged: boolean };
  "diagnosis.finished": { outcome: "diagnosed" | "not-reproduced" | "inconclusive"; digest: string };
  /** From a benchmark, beside those of the diagnosis that plans it. */
  "benchmark.started": { incident: string; workloads: (number | null)[]; pairs: number; parallel: number };
  "benchmark.planned": { workload: number | null; selections: number; diagnosisDigest: string };
  "sample.finished": Sample;
  /** From a benchmark on a prepared disk. Both times are in neither arm. */
  "preparation.finished": { ms: number; disk: PreparedDisk | null };
  "prepared-disk.removed": { ms: number } & CleanupReceipt;
  "benchmark.finished": { outcome: "measured" | "inconclusive"; digest: string };
  "run.finished": { outcome: "conclusive" | "inconclusive"; accepted: string[]; digest: string };
}

export type EventType = keyof EventData;

export type ForkLabEvent = {
  [Type in EventType]: {
    readonly v: 1;
    readonly seq: number;
    readonly at: string;
    readonly runId: string;
    /** On every line, so no excerpt of a stream can pass for a live run. */
    readonly provider: ProviderInfo["kind"];
    readonly live: boolean;
    readonly type: Type;
    readonly branch?: string;
    readonly data: EventData[Type];
  };
}[EventType];

export type EventSink = (event: ForkLabEvent) => void;
export type Emit = <Type extends EventType>(type: Type, data: EventData[Type], branch?: string) => void;

/**
 * Gives every event to every sink. When one of them fails, the others still get it, and then this throws. From then on it
 * throws at each event, since a record with a hole in it is no evidence, also when later events could be written again.
 */
export function eventStream(
  options: { runId: string; provider: ProviderInfo; now?: () => Date },
  sinks: readonly EventSink[],
): Emit {
  const now = options.now ?? (() => new Date());
  let seq = 0;
  let lost: { readonly error: unknown } | undefined;
  return (type, data, branch) => {
    const event = {
      v: 1,
      seq: ++seq,
      at: now().toISOString(),
      runId: options.runId,
      provider: options.provider.kind,
      live: options.provider.live,
      type,
      ...(branch === undefined ? {} : { branch }),
      data,
    } as ForkLabEvent;
    for (const sink of sinks) {
      try {
        sink(event);
      } catch (error) {
        lost ??= { error };
      }
    }
    if (lost !== undefined) throw lost.error;
  };
}

/** What happens, written down for as long as that can be done. */
export interface Tape {
  /** Never throws. Whoever removes machines must not be stopped by a full disk. */
  readonly emit: Emit;
  /** Aborts with the first event that is lost: nothing new may begin then. */
  readonly signal: AbortSignal;
  /** Why this can be no evidence, or null. To be asked after the last event. */
  readonly problem: () => string | null;
}

export function onTape(emit: Emit): Tape {
  const lost = new AbortController();
  return {
    signal: lost.signal,
    problem: () => (lost.signal.aborted ? (lost.signal.reason as Error).message : null),
    emit: (type, data, branch) => {
      try {
        emit(type, data, branch);
      } catch (error) {
        lost.abort(new Error(`not everything that happened could be written down, so nothing more was begun: ${error instanceof Error ? error.message : String(error)}`));
      }
    },
  };
}

/** Appends one JSON object per line. Writes are synchronous, so a crash loses no event already emitted. Only its owner can read it. */
export function jsonlFile(path: string): { sink: EventSink; close: () => void } {
  const file = openSync(path, "a", 0o600);
  let torn = false;
  const sink: EventSink = (event) => {
    // After a line that did not fit, the next one begins on a line of its own.
    const before = torn ? "\n" : "";
    torn = true;
    writeAll(file, `${before}${JSON.stringify(event)}\n`);
    torn = false;
  };
  return { sink, close: () => closeSync(file) };
}
