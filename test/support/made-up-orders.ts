// A report on `orders` as a cluster would give it, made from nothing but the published projection and values that are made up
// here. No database and no cluster is needed for it. If the projection of such a report is the published one again, nothing
// in what is published came from anywhere else than the named fields.
import type { Projection } from "../../scripts/demo/projection.ts";
import { GUEST } from "../../scripts/evidence/projection.ts";
import { sealDiagnosis, type DiagnosisReport } from "../../src/causal/report.ts";
import { digestOf, sha256 } from "../../src/core/canonical.ts";
import { adapterOf } from "../../src/causal/adapter.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { patched, readTrace, tracePath } from "../../src/incidents/incident.ts";
import type { SmokeEvidence } from "../../src/live/smoke.ts";

type Any = any;

/** What the source and its forks say of themselves. None of it may get out, and neither may a digest of all of it. */
export const MARKS: Readonly<Record<string, string | number | null>> = {
  "application.process": 41717, "application.started": 98989898, "postgres.process": 31313, "postgres.started": "2026-01-01 00:00:00.171717+00", "postgres.system": "7171717171717171717",
  ...Object.fromEntries(["shop-1", "shop-2"].flatMap((session, at) => [
    [`${session}.backend`, 51515 + at], [`${session}.connected`, `2026-01-01 00:00:01.${272727 + at}+00`], [`${session}.last-statement-began`, at === 0 ? "2026-01-01 00:00:02.373737+00" : null],
    [`${session}.transaction`, at === 0 ? "9/474747" : null], [`${session}.transaction-began`, at === 0 ? "2026-01-01 00:00:02.363636+00" : null], [`${session}.transaction-id`, null],
  ])),
};
const NAMES = Object.keys(MARKS).sort();

const VIRTAX = { kind: "virtax", label: "Virtax cluster", live: true, capturesMemory: true } as const;
const ORDINARY = Array.from({ length: 9 }, (_, index) => `s${index + 1}`), RACE = ORDINARY.slice(0, 4);

export interface MadeUp {
  readonly smoke: SmokeEvidence;
  readonly run: object;
  /** The ids of a machine, its disk and the process in it. */
  readonly ids: { readonly machine: string; readonly disk: string; readonly instance: string };
  /** Of the agent beside the application, when it is another one than this repository has. */
  readonly guestSha256?: string;
}

const replayed = ({ ids }: MadeUp, rows: readonly { purpose: string; kept: readonly string[]; verdict: string; reason?: string | null; startedAsCaptured?: boolean }[]) =>
  rows.map(({ purpose, kept, verdict, reason = null, startedAsCaptured = true }, index) => ({
    run: index + 1, purpose, removed: [], kept, verdict, reason, broken: [], seed: 1, branch: { name: `fork-${index + 1}`, id: ids.machine, disk: ids.disk }, instance: ids.instance, startedAsCaptured,
    continuity: digestOf(startedAsCaptured ? MARKS : { another: index }), fingerprint: digestOf([kept, verdict]), ms: { fork: 1, replay: 1, release: 1 }, cleanup: { removed: [ids.machine, ids.disk], left: [] },
  }));

function base({ guestSha256 }: MadeUp) {
  const incident = incidentOf("orders");
  const { id, title, synthetic, app } = incident;
  return {
    incident,
    body: {
      schema: "rewind.diagnosis/1", provider: VIRTAX, forks: "memory",
      incident: { id, title, synthetic, appSha256: sha256(app), oracleSha256: incident.oracleSha256, guestSha256: guestSha256 ?? adapterOf(incident).sha256, adapter: "http-postgres" },
      trace: readTrace(tracePath(id)),
    },
  };
}

const seal = ({ run }: MadeUp, body: Any, evidence: Any, change: (report: Any) => void): DiagnosisReport => {
  const made = structuredClone({ run: { ...run, image: { reference: GUEST, digest: null } }, body, evidence }) as Any;
  change(made);
  return JSON.parse(JSON.stringify(sealDiagnosis(made.run, made.body, made.evidence)));
};

/** The whole diagnosis. */
export function ordersFrom({ incidents, postgres }: Projection, given: MadeUp, change: (report: Any) => void = () => {}): DiagnosisReport {
  const { incident, body } = base(given);
  const shown = incidents.find(({ id }) => id === "orders")!;
  const all = shown.events.map(({ id }) => id);
  const { moment, unrepaired } = postgres;
  const checks = Object.entries({
    "request-under-way": [{ key: "order:O-101:stock-read", task: "order O-101" }],
    "stock-it-has-read": [{ gate: "order:O-101:stock-read", task: "order O-101", seen: moment.read }],
    "transaction-is-open": { [moment.open]: "idle in transaction", [moment.idle]: "idle" },
    "its-last-statement": moment.statement,
    "nothing-of-it-is-written": moment.written,
    stock: { BOWL: 5, MUG: 12, PLATE: 8, VASE: 1 },
  }).map(([id, value]) => ({ id, pass: true, expected: value, actual: value }));
  const tested = ({ pass, reproduces }: { pass: boolean; reproduces: boolean }) => ({ pass, reproduces, failedChecks: [], skipped: [], error: null });
  const testedAll = (each: Readonly<Record<string, { pass: boolean; reproduces: boolean }>>) => Object.fromEntries(Object.entries(each).map(([name, result]) => [name, tested(result)]));
  const verdictOf = ({ pass, reproduces }: { pass: boolean; reproduces: boolean }) => (pass ? "clean" : reproduces ? "reproduces" : "other-failure");

  // The search takes as many of each kind as it did, in some order. The rest is what the four tests of each repair showed.
  const { baseline, confirm, reduce, recheck } = shown.replays.byPurpose as Record<string, number>;
  const kinds = [...Array(reduce).fill("reduce"), ...Array(recheck).fill("recheck")];
  const search = shown.answers.flatMap(({ kept, verdict, replays, reason }) =>
    Array.from({ length: replays }, () => ({ purpose: kept.length === 0 && baseline! > 0 ? "baseline" : kept.length === all.length && confirm! > 0 ? "confirm" : (kinds.shift() ?? "exact"), kept, verdict, reason })));
  const where: Readonly<Record<string, readonly string[]>> = { witness: shown.witness, recorded: all, ordinary: ORDINARY, cleanRoom: RACE };
  const rehearsed = (purpose: string, results: Readonly<Record<string, { pass: boolean; reproduces: boolean }>>) => Object.entries(results).map(([test, result]) => ({ purpose, kept: where[test]!, verdict: verdictOf(result), startedAsCaptured: test !== "cleanRoom" }));
  const { strict, lenient, recorded } = shown.freshStart;
  const counterfactuals = replayed(given, [
    ...search,
    ...[strict, lenient].map(({ verdict, reason }) => ({ purpose: "reset", kept: shown.witness, verdict, reason, startedAsCaptured: false })),
    { purpose: "reset", kept: all, verdict: recorded.verdict, startedAsCaptured: false },
    ...rehearsed("control", unrepaired),
    ...shown.repairs.flatMap(({ checks: results }) => rehearsed("intervention", results)),
  ]);
  return seal(given, {
    ...body,
    captured: { fingerprint: "f".repeat(64), suspended: shown.suspended, checks, continuity: NAMES },
    settings: { confirmRuns: 2, maxRuns: 400, maxMs: 600_000, exact: true },
    search: {
      confirmed: true, fullTrace: "reproduces", problem: null, stopped: null, witness: shown.witness, reductions: shown.reductions.map((to) => ({ by: "part", from: all.length, to })),
      oneMinimal: { proven: true, missing: [], deletions: shown.deletions.map(({ event, kept, verdict, replays }) => ({ event, removed: [event], kept, verdict, runs: replays, reason: null })) },
      exact: { exhaustedThrough: 2, evaluated: shown.shorter.possible, inadmissible: 0, unresolved: [], globalMinimum: true },
    },
    claim: shown.claim,
    timeline: shown.steps.map(({ id, notes }) => ({ id, action: shown.events.find((event) => event.id === id)!.action, applied: true, why: null, resumed: [], notes })),
    reset: { strict: { verdict: strict.verdict, reason: strict.reason }, lenient, recorded },
    unrepaired: { sound: true, ...testedAll(unrepaired) },
    interventions: shown.repairs.map(({ id, title, hypothesis, verdict, checks: results }, index) => ({ id, title, hypothesis, provenance: "fixture", patchedSha256: sha256(patched(incident.app, incident.interventions[index]!)), verdict, ...testedAll(results) })),
    isolation: shown.isolation, outcome: "diagnosed", problems: [], cleanedUp: true,
  }, {
    sourceInstance: given.ids.instance, sourceContinuity: MARKS, counterfactuals, remembered: 0, charged: counterfactuals.length, mostBranchesAtOnce: shown.replays.mostAtOnce,
    cleanup: { removed: Array.from({ length: shown.cleanup.removed }, (_, index) => `${given.ids.machine}${index}`), left: [] },
  }, change);
}

/** The two ends of the recording, and nothing between them. */
export function reproductionFrom({ incidents, audited }: Projection, given: MadeUp, change: (report: Any) => void = () => {}): DiagnosisReport {
  const all = incidents.find(({ id }) => id === "orders")!.events.map(({ id }) => id);
  const { body } = base(given);
  const counterfactuals = replayed(given, [
    ...Array.from({ length: audited.clean }, () => ({ purpose: "baseline", kept: [], verdict: "clean" })),
    ...Array.from({ length: audited.reproduces }, () => ({ purpose: "confirm", kept: all, verdict: "reproduces" })),
  ]);
  return seal(given, { ...body, captured: { fingerprint: "f".repeat(64), suspended: ["order O-101"], checks: [], continuity: NAMES }, claim: "reproduces", outcome: "inconclusive", problems: ["the search ended early: the budget of 4 replays is used up"], cleanedUp: true }, {
    sourceInstance: given.ids.instance, sourceContinuity: MARKS, counterfactuals, mostBranchesAtOnce: 1,
    cleanup: { removed: Array.from({ length: audited.cleanup.removed }, (_, index) => `${given.ids.machine}${index}`), left: [] },
  }, change);
}
