import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, sha256 } from "../core/canonical.ts";
import { MOST_BYTES, readJsonFile } from "../core/read-file.ts";
import type { Adapter } from "../causal/adapter.ts";
import { parseTrace, type Failure, type Trace, type TraceEvent } from "../causal/trace.ts";
import type { Check } from "../experiment/subject.ts";

/** What a machine reported of its application: its data, and who waits for what. Raw, and judged only out here. */
export interface Observation {
  readonly state: unknown;
  readonly waiting: readonly { readonly key: string; readonly task: string }[];
  /**
   * What only the captured moment itself still has: process ids and start times, connections, open transactions. Every fork
   * of memory has to show all of it unchanged. It is never the same in a machine that was led to the same state again.
   */
  readonly continuity?: Continuity;
}

export type Continuity = Readonly<Record<string, string | number | null>>;

/** Events and what the books have to say afterwards, worked out by hand. */
export interface Rehearsal {
  readonly events: readonly TraceEvent[];
  judge(seen: Observation): Check[];
}

/** A change to the application's code, tried on the captured process without restarting it. */
export interface Intervention {
  readonly id: string;
  readonly title: string;
  readonly hypothesis: string;
  /** Written in advance, with the bug known, by the coding agent that built this repository. */
  readonly provenance: "fixture";
  readonly edits: readonly { readonly find: string; readonly replace: string }[];
}

/** One application with one incident. Everything the engine knows of either comes from here. */
export interface Incident {
  readonly id: string;
  readonly title: string;
  /**
   * True only where somebody declares that the application, its data and its recording are made up. Nothing here can find
   * that out. Without the declaration a report says that there is none, and is never published by itself.
   */
  readonly synthetic?: boolean;
  /** What runs the application in its machine. Left out for the applications made of suspended tasks. */
  readonly adapter?: Adapter;
  /** The application's code, or that part of it which a repair may change. */
  readonly app: string;
  /** Digest of the module that judges, expectations included. */
  readonly oracleSha256: string;
  /** Where the length of the warm-up can be chosen: how much ordinary work it does. The incident after it is the same. */
  readonly workload?: { readonly size: number; readonly unit: string; readonly most: number; at(size: number): Incident };
  /** What happened before the capture. Ends with work under way. */
  readonly warmUp: readonly TraceEvent[];
  /** What the captured process has to be in the middle of. An empty or idle one would make the capture pointless. */
  warm(seen: Observation): Check[];
  /** Every invariant that is broken, by the raw books alone. */
  judge(seen: Observation): Failure[];
  readonly interventions: readonly Intervention[];
  /** The recorded incident, once a repair is in: what the books have to say then. */
  afterRepair(seen: Observation): Check[];
  /** Ordinary business from the captured state on. It works before a repair, and has to work after it. */
  readonly ordinary: Rehearsal;
  /** The incident as a test on a freshly started application would play it. */
  readonly cleanRoom: Rehearsal;
}

const FIXTURES = join(import.meta.dirname, "../../fixtures/incidents");

export const readApp = (id: string): string => readFileSync(join(FIXTURES, id, "app.mjs"), "utf8");
export const tracePath = (id: string): string => join(FIXTURES, id, "trace.json");

export const readTrace = (path: string): Trace => parseTrace(readJsonFile(path, MOST_BYTES.trace));

/**
 * The incident as it goes with this trace. A trace of somebody's own can hold real data although the application is made up.
 * So it has to say that it is synthetic, unless all of it is a part of the recording that comes with the incident.
 */
export function withTrace(incident: Incident, trace: Trace, recording: Trace): Incident {
  const known = new Set(recording.events.map((event) => canonicalJson(event)));
  const own = trace.title === recording.title && canonicalJson(trace.failure) === canonicalJson(recording.failure) && trace.events.every((event) => known.has(canonicalJson(event)));
  return { ...incident, synthetic: incident.synthetic === true && (trace.synthetic ?? own) };
}

/** The application with an intervention in it. An edit that does not fit exactly once is an error, not a guess. */
export function patched(app: string, { id, edits }: Intervention): string {
  return edits.reduce((source, { find, replace }) => {
    if (source.split(find).length !== 2) throw new Error(`intervention ${id} does not fit the application`);
    return source.replace(find, () => replace);
  }, app);
}

/** Short for events that nothing depends on, as the rehearsals run them all. */
export const happens = (list: readonly (readonly [action: string, args?: TraceEvent["args"]])[]): TraceEvent[] =>
  list.map(([action, args = {}], index) => ({ id: `s${index + 1}`, action, deps: [], args }));

export const check = (id: string, expected: unknown, actual: unknown): Check => ({
  id,
  pass: canonicalJson(expected) === canonicalJson(actual ?? null),
  expected,
  actual: actual ?? null,
});

export const digestOfModule = (path: string): string => sha256(readFileSync(path));

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
