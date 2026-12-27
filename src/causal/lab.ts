import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { digestOf } from "../core/canonical.ts";
import { quoted } from "../core/foreign.ts";
import type { Observation } from "../incidents/incident.ts";
import { problemOf, type CleanupReceipt, type ExecResult, type ProviderInfo } from "../providers/provider.ts";
import type { Adapter } from "./adapter.ts";
import type { TraceEvent } from "./trace.ts";

const FIXTURES = join(import.meta.dirname, "../../fixtures/rewind");
export const SERVICE = readFileSync(join(FIXTURES, "service.mjs"), "utf8");
export const REPLAY = readFileSync(join(FIXTURES, "replay.mjs"), "utf8");

/** A running application in a place of its own. */
export interface Branch {
  readonly id: string;
  readonly name: string;
  /** The disk that is this branch's alone, where there is one. */
  readonly disk?: string;
}

export interface CapturedPoint {
  readonly id: string;
  readonly name: string;
}

/** What the application's host is asked to do: apply these events, in this order. No events only looks. */
export interface Job {
  readonly nonce: string;
  readonly seed: number;
  readonly events: readonly TraceEvent[];
  /** New code for the application, or null to leave it alone. */
  readonly patch: string | null;
  /** What to do about an event that cannot happen: end there, or leave it out and go on. */
  readonly onInapplicable: "stop" | "skip";
}

/**
 * A place that runs applications, captures one while it runs, and carries on from there as often as asked.
 * Every method rejects on an infrastructure failure, except the two that remove things, which report what is left.
 */
export interface Lab {
  readonly info: ProviderInfo;
  /**
   * `memory`: a fork is the captured process itself, going on, with its memory and its suspended work.
   * `rebuilt`: a fork is a new process that was led to the same state again. That shows nothing about capturing memory.
   */
  readonly forks: "memory" | "rebuilt";
  /** The kind of application it runs. The one with suspended tasks, unless it says otherwise. */
  readonly adapter?: Adapter;
  start(name: string, app: string): Promise<Branch>;
  capture(branch: Branch, name: string): Promise<CapturedPoint>;
  fork(point: CapturedPoint, name: string): Promise<Branch>;
  send(branch: Branch, job: Job, timeoutMs: number): Promise<ExecResult>;
  /** Stops the branch of this name and removes all that was made for it, also when starting it failed halfway. */
  release(name: string): Promise<CleanupReceipt>;
  cleanup(): Promise<CleanupReceipt>;
}

export const serviceCommand = (port: number, app: string, locked = false): string[] => ["node", "--input-type=module", "-e", SERVICE, String(port), app, ...(locked ? ["locked"] : [])];
export const REPLAY_COMMAND = ["node", "--input-type=module", "-e", REPLAY];
export const replayInput = (port: number, job: Job, secret?: string): string => JSON.stringify({ port, readyMs: 20_000, job, secret });

export interface ReplayedStep {
  readonly id: string;
  readonly action: string;
  readonly applied: boolean;
  /** Why the event could not happen. */
  readonly why: string | null;
  /** Suspended work that went on, in the order the scheduler chose. */
  readonly resumed: readonly string[];
  readonly notes: readonly string[];
}

export interface Replayed {
  /** Drawn when the process started. The same in every fork that carries on from its memory. */
  readonly instance: string;
  readonly pid: number;
  readonly before: Observation;
  readonly steps: readonly ReplayedStep[];
  /** What the application threw, if it did. */
  readonly crash: string | null;
  readonly after: Observation;
}

/** Digest of the application's data and its suspended work, and of nothing that differs from process to process, such as its continuity. */
export const fingerprintOf = ({ state, waiting }: Observation): string => digestOf({ state, waiting });

/** Has a branch do a job. Rejects unless it answers this very job, in full. */
export async function replay(lab: Lab, branch: Branch, job: Omit<Job, "nonce">, timeoutMs: number): Promise<Replayed> {
  const nonce = randomUUID();
  const ran = await lab.send(branch, { nonce, ...job }, timeoutMs);
  const problem = problemOf(ran, timeoutMs);
  if (ran.timedOut) throw new Error(`${branch.name} ${problem}`);
  if (problem !== null) throw new Error(`the replay in ${branch.name} ${problem}: ${quoted(reasonIn(ran.stderr))}`);
  const prefix = `REWIND-REPLAY ${nonce} `;
  const lines = ran.stdout.split("\n").filter((line) => line.startsWith(prefix));
  if (lines.length !== 1) throw new Error(`expected one answer from ${branch.name}, found ${lines.length}`);
  let answer: unknown;
  try {
    answer = JSON.parse(lines[0]!.slice(prefix.length));
  } catch {
    throw new Error(`the answer of ${branch.name} is not valid JSON`);
  }
  if (!isReplayed(answer, nonce, job.events)) throw new Error(`the answer of ${branch.name} does not have the expected shape`);
  return answer;
}

function isReplayed(value: unknown, nonce: string, events: readonly TraceEvent[]): value is Replayed {
  const answer = value as (Partial<Replayed> & { nonce?: unknown }) | null;
  const isObservation = (each: Observation | undefined) =>
    typeof each?.state === "object" && each.state !== null && Array.isArray(each.waiting) && each.waiting.every((wait) => typeof wait?.key === "string" && typeof wait.task === "string") &&
    (each.continuity === undefined || isContinuity(each.continuity));
  return (
    typeof answer === "object" &&
    answer !== null &&
    answer.nonce === nonce &&
    typeof answer.instance === "string" &&
    answer.instance.length === 36 &&
    Number.isInteger(answer.pid) &&
    isObservation(answer.before) &&
    isObservation(answer.after) &&
    (answer.crash === null || typeof answer.crash === "string") &&
    Array.isArray(answer.steps) &&
    // The steps have to be the events that were asked for, from the first on. Fewer only when it says why.
    answer.steps.every((step, index) => step?.id === events[index]?.id && typeof step.applied === "boolean" && Array.isArray(step.resumed) && Array.isArray(step.notes)) &&
    (answer.steps.length === events.length || (answer.steps.length < events.length && (answer.crash !== null || answer.steps.at(-1)?.applied === false)))
  );
}

const isContinuity = (value: unknown): boolean =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every((each) => each === null || typeof each === "string" || typeof each === "number");

/** What the program in the machine said was wrong. When it answered with a reason, that is all of it, and no stack trace. */
function reasonIn(text: string): string {
  const answered = /^Error: the service failed: (\{.*\})$/m.exec(text)?.[1];
  if (answered !== undefined) {
    try {
      const { error } = JSON.parse(answered) as { error?: unknown };
      if (typeof error === "string" && error.trim() !== "") return error.trim().slice(0, 1000);
    } catch {}
  }
  return text.trim().slice(-500) || "no message";
}
