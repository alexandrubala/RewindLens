import { canonicalJson } from "../core/canonical.ts";
import { told, withheld, withoutForeign } from "../core/foreign.ts";
import type { MeasuredReplay, Sample } from "../benchmark/sample.ts";
import type { PreparedDisk } from "../benchmark/prepared.ts";
import type { Counterfactual, InterventionResult, ResetResult } from "../causal/diagnosis.ts";
import type { Rehearsed, RehearsalResult } from "../causal/rehearsal.ts";
import type { Failure } from "../causal/trace.ts";
import type { SmokeCheck } from "../live/smoke.ts";
import type { CleanupReceipt, ProviderInfo } from "../providers/provider.ts";
import type { StorageSeen } from "../providers/virtax/storage.ts";
import type { EventData, EventType, ForkLabEvent } from "./events.ts";
import type { ScenarioResult } from "./verdict.ts";
import type { Check } from "./subject.ts";

/** What of one value may stand in the log. It never throws, and what it does not know it leaves out: a log is no reason to stop a run. */
type Rule = (value: unknown) => unknown;

const MOST_CHARACTERS = 2000;
/** Something of a shape that nobody expects here. How large it is may be known, and nothing of it. */
const unread: Rule = (value) => withheld(typeof value === "string" ? value.length : lengthOf(value));
function lengthOf(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}
const text =
  (how: (text: string) => string): Rule =>
  (value) => (typeof value === "string" ? how(value.length > MOST_CHARACTERS ? `${value.slice(0, MOST_CHARACTERS)}… ${withheld(value.length - MOST_CHARACTERS)}` : value) : unread(value));

const number: Rule = (value) => (typeof value === "number" ? value : unread(value));
const flag: Rule = (value) => (typeof value === "boolean" ? value : unread(value));
/** An id, a name or a title that this program, its operator or the cluster has given. */
const name = text(told);
/** A sentence of this program. The words of others that it quotes are left out. */
const words = text(withoutForeign);
/** What a cluster says of a failure, or of why something has to wait. */
const clusters = text(told);
/** A digest or an id that is worked out or drawn, also where an application hands it over: it has this form, or it is not one. */
const drawn: Rule = (value) => (typeof value === "string" && /^(?:[0-9a-f]{64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(value) ? value : unread(value));
/** Whatever an application prints or shows. Numbers and yes or no stay, unless a number looks like somebody's. */
const theirs: Rule = (value) => (value === null || typeof value === "boolean" || (typeof value === "number" && told(String(value)) === String(value)) ? value : unread(value));

const maybe =
  (rule: Rule): Rule =>
  (value) => (value === null || value === undefined ? value : rule(value));
const list =
  (rule: Rule): Rule =>
  (value) => (Array.isArray(value) ? value.map(rule) : unread(value));
const each =
  (rule: Rule): Rule =>
  (value) => (typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [told(key), rule(item)])) : unread(value));

/** Every field that the type has needs a rule, or this does not compile. One that comes without a rule is counted, and not named. */
type Fields<Data> = { readonly [Key in keyof Required<Data>]: Rule };
const shape =
  <Data>(fields: Fields<Data>): Rule =>
  (value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return unread(value);
    const kept: Record<string, unknown> = {};
    let unlisted = 0;
    for (const [key, item] of Object.entries(value)) {
      if (Object.hasOwn(fields, key)) kept[key] = item === undefined ? undefined : fields[key as keyof Data](item);
      else unlisted++;
    }
    return unlisted === 0 ? kept : { ...kept, unlisted };
  };

/** What this program expects, whatever its shape. */
const own: Rule = (value) => (typeof value === "string" ? name(value) : Array.isArray(value) ? value.map(own) : typeof value === "object" && value !== null ? each(own)(value) : value);
const checked =
  <Data extends Check>(fields: Omit<Fields<Data>, keyof Check>): Rule =>
  (value) => {
    const shown = shape<Data>({ ...fields, id: name, pass: flag, expected: own, actual: theirs } as unknown as Fields<Data>)(value);
    // What came out as it was meant to says nothing that was not known before.
    const { pass, expected, actual } = (value ?? {}) as Partial<Check>;
    return pass === true && expected !== undefined && canonicalJson(expected) === canonicalJson(actual ?? null) ? { ...(shown as object), actual: own(expected) } : shown;
  };
const check = checked<Check>({});
const receipt = shape<CleanupReceipt>({ removed: list(name), left: list(shape<CleanupReceipt["left"][number]>({ id: name, why: clusters })) });
const failure = shape<Failure>({ invariant: name, subject: theirs, found: number });
const provider = shape<ProviderInfo>({ kind: name, label: name, live: flag, capturesMemory: flag });
const branch = shape<Counterfactual["branch"]>({ name, id: maybe(name), disk: maybe(name) });

/** Why a replay went as it did. After these words it is the application that speaks, and what else is broken is named by what it has in its books. */
const THEIR_WORDS = /^(\S+ cannot happen: |the application threw: |the source could not be warmed up: )([^]+)$/;
const reason = text((given) => {
  const [, own, rest] = THEIR_WORDS.exec(given) ?? [];
  return own === undefined ? withoutForeign(given) : `${told(own)}${withheld(rest!.length)}`;
});
/** Beside a verdict, which says when the reason lists what was found broken. */
const judged =
  <Data extends { readonly verdict: unknown; readonly reason: unknown }>(fields: Omit<Fields<Data>, "verdict" | "reason">): Rule =>
  (value) => shape<Data>({ ...fields, verdict: name, reason: maybe((value as Partial<Data> | null)?.verdict === "other-failure" ? unread : reason) } as unknown as Fields<Data>)(value);

const rehearsal = shape<RehearsalResult>({ pass: flag, reproduces: flag, failedChecks: list(check), skipped: list(name), error: maybe(reason), runs: number });
const rehearsed = shape<Rehearsed>({ repair: maybe(name), test: name, failedChecks: maybe(list(check)), skipped: maybe(list(name)) });
const reset = judged<ResetResult["lenient"]>({ skipped: list(name), runs: number });
const timing = shape<EventData["operation.timed"]>({ operation: name, ms: number });
const replay = judged<MeasuredReplay>({ selection: number, fingerprint: maybe(drawn), asPlanned: flag, branch, instance: maybe(drawn), ms: each(maybe(number)), cleanup: receipt });
const pin = maybe(shape<{ on: number; workers: number }>({ on: number, workers: number }));
type Seen<Kind extends StorageSeen["kind"]> = Extract<StorageSeen, { readonly kind: Kind }>;
const STORAGE: Readonly<Record<StorageSeen["kind"], Rule>> = {
  disk: shape<Seen<"disk">>({ kind: name, moment: name, id: name, name, sizeBytes: number, ownBytes: maybe(number), frozen: flag, from: maybe(name), architecture: maybe(name), doubtful: maybe(clusters), pinned: pin }),
  point: shape<Seen<"point">>({ kind: name, moment: name, id: name, name, of: name, cpus: number, memoryBytes: number, disks: each(name), doubtful: maybe(clusters), pinned: pin }),
  machine: shape<Seen<"machine">>({ kind: name, moment: name, id: name, name, worker: maybe(name), drives: list(shape<Seen<"machine">["drives"][number]>({ disk: name, boot: flag, readBytes: maybe(number), writtenBytes: maybe(number) })) }),
};

const RULES: { readonly [Type in EventType]: Rule } = {
  "run.started": shape<EventData["run.started"]>({ subject: name, candidates: list(name), maxParallel: number, provider }),
  "source.provisioned": shape<EventData["source.provisioned"]>({ machine: name }),
  "source.incident-reached": shape<EventData["source.incident-reached"]>({ fingerprint: drawn }),
  "point.captured": shape<EventData["point.captured"]>({ point: name, of: name }),
  "branch.forked": shape<EventData["branch.forked"]>({ machine: name, fingerprint: drawn, matchesBaseline: flag }),
  "candidate.patched": shape<EventData["candidate.patched"]>({ files: list(name), provenance: name }),
  "scenario.finished": shape<EventData["scenario.finished"]>({
    result: shape<ScenarioResult>({ id: name, kind: name, title: name, outcome: name, checks: list(check), error: words }), durationMs: number, stderr: (value) => (value === "" ? value : unread(value)),
  }),
  "control.judged": shape<EventData["control.judged"]>({ reproduced: flag, problems: list(words) }),
  "candidate.judged": shape<EventData["candidate.judged"]>({ verdict: name, reasons: list(words) }),
  "branch.released": receipt,
  "baseline.rechecked": shape<EventData["baseline.rechecked"]>({ sourceUnchanged: flag, lateForkMatches: flag }),
  "cleanup.finished": receipt,
  "run.failed": shape<EventData["run.failed"]>({ message: reason }),
  "capture.inventory": shape<EventData["capture.inventory"]>({
    data: name, holds: list(name), given: list(shape<EventData["capture.inventory"]["given"][number]>({ what: name, bytes: number, sha256: drawn })), unseen: list(name), expires: name,
  }),
  "capacity.checked": shape<EventData["capacity.checked"]>({
    size: shape<EventData["capacity.checked"]["size"]>({ cpus: number, memoryBytes: number }), machines: number, workers: number, silent: number, fits: maybe(number), poolFreeBytes: maybe(number), impossible: maybe(words), tight: maybe(words),
  }),
  "resource.created": shape<EventData["resource.created"]>({ type: name, id: name, name, label: name }),
  "operation.timed": timing,
  "image.resolved": shape<EventData["image.resolved"]>({ reference: maybe(name), digest: maybe(name) }),
  "machine.waiting": shape<EventData["machine.waiting"]>({ machine: name, why: clusters }),
  "call.problem": shape<EventData["call.problem"]>({ stage: name, outcome: name, class: maybe(name), code: maybe(name), attempts: number, ms: number, message: maybe(clusters) }),
  "call.attempt": shape<EventData["call.attempt"]>({ stage: name, attempt: number, outcome: name, class: maybe(name), code: maybe(name), ms: number, pauseMs: maybe(number), message: maybe(clusters) }),
  "storage.seen": (value) => {
    const { kind } = (value ?? {}) as Partial<StorageSeen>;
    return kind !== undefined && Object.hasOwn(STORAGE, kind) ? STORAGE[kind](value) : unread(value);
  },
  "smoke.started": shape<EventData["smoke.started"]>({ image: name, build: name, label: name }),
  "check.finished": checked<SmokeCheck>({ proves: name }),
  "smoke.finished": shape<EventData["smoke.finished"]>({ outcome: name, digest: drawn }),
  "diagnosis.started": shape<EventData["diagnosis.started"]>({
    // From the recording, which whoever began the run has given.
    incident: name, events: number, failure: shape<Failure>({ invariant: name, subject: name, found: number }), seed: number, forks: name, concurrency: number,
  }),
  "source.warmed": shape<EventData["source.warmed"]>({ branch: name, instance: drawn, fingerprint: drawn, suspended: list(theirs) }),
  "counterfactual.finished": judged<Counterfactual>({
    run: number, purpose: name, rehearsal: rehearsed, removed: list(name), kept: list(name), broken: maybe(list(failure)), seed: number, branch, instance: maybe(drawn), startedAsCaptured: maybe(flag), continuity: drawn, fingerprint: maybe(drawn),
    ms: each(maybe(number)), cleanup: receipt,
  }),
  "trace.reduced": shape<EventData["trace.reduced"]>({ by: name, from: number, to: list(name) }),
  "reset.finished": shape<ResetResult>({ strict: judged<ResetResult["strict"]>({ runs: number }), lenient: reset, recorded: reset }),
  "intervention.judged": shape<InterventionResult>({
    id: name, title: name, hypothesis: name, provenance: name, patchedSha256: drawn, verdict: name, witness: rehearsal, recorded: rehearsal, ordinary: rehearsal, cleanRoom: rehearsal,
  }),
  "isolation.checked": shape<EventData["isolation.checked"]>({ sourceUnchanged: flag, bystanderUnchanged: flag }),
  "diagnosis.finished": shape<EventData["diagnosis.finished"]>({ outcome: name, digest: drawn }),
  "benchmark.started": shape<EventData["benchmark.started"]>({ incident: name, workloads: list(maybe(number)), pairs: number, parallel: number }),
  "benchmark.planned": shape<EventData["benchmark.planned"]>({ workload: maybe(number), selections: number, diagnosisDigest: drawn }),
  "sample.finished": shape<Sample>({
    workload: maybe(number), pair: number, arm: name, first: flag, totalMs: number, ms: each(maybe(number)), sourceInstance: maybe(drawn), replays: list(replay), operations: list(timing), mostMachinesAtOnce: number, cleanup: receipt,
    problem: maybe(reason),
  }),
  "preparation.finished": shape<EventData["preparation.finished"]>({
    ms: number,
    disk: maybe(shape<PreparedDisk>({ id: name, name, label: name, reference: maybe(name), digest: maybe(name), sizeBytes: number, architecture: maybe(name), pinned: maybe(shape<NonNullable<PreparedDisk["pinned"]>>({ ms: number, workers: number })) })),
  }),
  "prepared-disk.removed": shape<EventData["prepared-disk.removed"]>({ ms: number, removed: list(name), left: list(shape<CleanupReceipt["left"][number]>({ id: name, why: clusters })) }),
  "benchmark.finished": shape<EventData["benchmark.finished"]>({ outcome: name, digest: drawn }),
  "run.finished": shape<EventData["run.finished"]>({ outcome: name, accepted: list(name), digest: drawn }),
};

/**
 * An event as it may stand in the log of a run, and in what `--json` prints: what this program knows by name, and no more. What an
 * application prints, shows or throws is not in it, however harmless it looks, since nothing here can tell. An event or a field that has
 * no rule says only how much it was. The report of the run is evidence and keeps what it was judged by, and so does the raw log.
 */
export function eventView(event: ForkLabEvent): ForkLabEvent {
  const { v, seq, at, runId, provider: kind, live, type, branch: on, data } = event;
  const rule = Object.hasOwn(RULES, type) ? RULES[type] : unread;
  return { v, seq, at, runId, provider: kind, live, type, ...(on === undefined ? {} : { branch: name(on) }), data: rule(data) } as ForkLabEvent;
}
