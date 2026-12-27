// Reports on `orders` and `holds` as a cluster would give them, made from nothing but the published projection and values that are
// made up here. No database and no cluster is needed for it. If the projection of such a report is the published one again, nothing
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

type Rehearsal = { readonly repair: string | null; readonly test: string; readonly failedChecks: readonly object[] | null; readonly skipped: readonly string[] };
type Row = { purpose: string; kept: readonly string[]; verdict: string; reason?: string | null; startedAsCaptured?: boolean; rehearsal?: Rehearsal };
/** Each on a fork of its own. All of their names begin with the planted one, so a search for that finds any of them. */
const replayed = ({ ids }: MadeUp, rows: readonly Row[]) =>
  rows.map(({ purpose, kept, verdict, reason = null, startedAsCaptured = true, rehearsal }, index) => {
    const [id, disk] = [ids.machine, ids.disk].map((planted) => (index === 0 ? planted : `${planted}${index.toString(16).padStart(4, "0")}`));
    return {
      run: index + 1, purpose, removed: [], kept, ...(rehearsal === undefined ? {} : { rehearsal }), verdict, reason, broken: [], seed: 1, branch: { name: `fork-${index + 1}`, id, disk }, instance: ids.instance, startedAsCaptured,
      continuity: digestOf(startedAsCaptured ? MARKS : { another: index }), fingerprint: digestOf([kept, verdict]), ms: { fork: 1, replay: 1, release: 1 }, cleanup: { removed: [id, disk], left: [] },
    };
  });

type Case = "orders" | "holds";
function base(id: Case, { guestSha256 }: MadeUp) {
  const incident = incidentOf(id);
  const { title, synthetic, app } = incident;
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

type Result = { readonly pass: boolean; readonly reproduces: boolean };
type Results = Readonly<Record<string, Result>>;

/** A whole diagnosis. `strict` is how version 7 writes it: two replays for each test, and how many there were beside every result. */
function diagnosed(id: Case, { incidents }: Projection, given: MadeUp, { moment, unrepaired, unlike, strict }: { moment: object; unrepaired: Results; unlike: string; strict: boolean }, change: (report: Any) => void): DiagnosisReport {
  const { incident, body } = base(id, given);
  const shown = incidents.find((each) => each.id === id)!;
  const all = shown.events.map((event) => event.id);
  const checks = Object.entries(moment).map(([name, value]) => ({ id: name, pass: true, expected: structuredClone(value), actual: structuredClone(value) }));
  const often = strict ? { runs: 2 } : {};
  const wrong = ({ pass }: Result) => (pass ? [] : [{ id: "made-up", pass: false, expected: [], actual: ["something"] }]);
  const testedAll = (each: Results) => Object.fromEntries(Object.entries(each).map(([name, result]) => [name, { ...result, failedChecks: wrong(result), skipped: [], error: null, ...often }]));
  /** Where a test fails and it is not the failure of the incident, `unlike` is what the replay itself came to. */
  const verdictOf = ({ pass, reproduces }: Result) => (pass ? "clean" : reproduces ? "reproduces" : unlike);
  const twice = (rows: readonly Row[]): Row[] => (strict ? [...rows, ...rows] : rows.map(({ rehearsal: _rehearsal, ...row }) => row));

  // The search takes as many of each kind as it did, in some order. The rest is what the four tests of each repair showed.
  const { baseline, confirm, reduce, recheck } = shown.replays.byPurpose as Record<string, number>;
  const kinds = [...Array(reduce).fill("reduce"), ...Array(recheck).fill("recheck")];
  const search = shown.answers.flatMap(({ kept, verdict, replays, reason }) =>
    Array.from({ length: replays }, () => ({ purpose: kept.length === 0 && baseline! > 0 ? "baseline" : kept.length === all.length && confirm! > 0 ? "confirm" : (kinds.shift() ?? "exact"), kept, verdict, reason })));
  const where: Readonly<Record<string, readonly string[]>> = { witness: shown.witness, recorded: all, ordinary: ORDINARY, cleanRoom: RACE };
  const rehearsed = (purpose: string, repair: string | null, results: Results): Row[] => Object.entries(results).map(([test, result]) =>
    ({ purpose, kept: where[test]!, verdict: verdictOf(result), startedAsCaptured: test !== "cleanRoom", rehearsal: { repair, test, failedChecks: wrong(result), skipped: [] } }));
  const { strict: exactly, lenient, recorded } = shown.freshStart;
  const fresh = (test: string, kept: readonly string[], { verdict, reason, skipped }: typeof lenient): Row => ({ purpose: "reset", kept, verdict, reason, startedAsCaptured: false, rehearsal: { repair: null, test, failedChecks: null, skipped } });
  const counterfactuals = replayed(given, [
    ...search,
    ...twice([fresh("strict", shown.witness, { ...exactly, skipped: lenient.skipped }), fresh("lenient", shown.witness, lenient), fresh("recorded", all, recorded)]),
    ...twice(rehearsed("control", null, unrepaired)),
    ...shown.repairs.flatMap((repair) => twice(rehearsed("intervention", repair.id, repair.checks))),
  ]);
  const lengths = shown.witness.map((_, events) => shown.answers.filter(({ kept }) => kept.length === events).length).map((admissible, events) => ({ events, admissible, ruledOut: admissible }));
  return seal(given, {
    ...body,
    captured: { fingerprint: "f".repeat(64), suspended: shown.suspended, checks, continuity: NAMES },
    settings: { confirmRuns: 2, maxRuns: strict ? 800 : 400, maxMs: 600_000, exact: true, ...(strict ? { confidence: "strict" } : {}) },
    search: {
      confirmed: true, fullTrace: "reproduces", problem: null, stopped: null, witness: shown.witness, reductions: shown.reductions.map((to, index) => ({ by: "subset", from: (shown.reductions[index - 1] ?? all).length, to })),
      oneMinimal: { proven: true, missing: [], deletions: shown.deletions.map(({ event, kept, verdict, replays }) => ({ event, removed: [event], kept, verdict, runs: replays, reason: null })) },
      exact: { exhaustedThrough: 2, evaluated: shown.shorter.possible, inadmissible: 0, unresolved: [], globalMinimum: true, ...(strict ? { missing: [], lengths } : {}) },
    },
    claim: shown.claim,
    timeline: shown.steps.map(({ id: event, notes }) => ({ id: event, action: shown.events.find((each) => each.id === event)!.action, applied: true, why: null, resumed: [], notes })),
    reset: { strict: { verdict: exactly.verdict, reason: exactly.reason, ...often }, lenient: { ...lenient, ...often }, recorded: { ...recorded, ...often } },
    unrepaired: { sound: true, ...testedAll(unrepaired) },
    interventions: shown.repairs.map(({ id: repair, title, hypothesis, verdict, checks: results }, index) => ({ id: repair, title, hypothesis, provenance: "fixture", patchedSha256: sha256(patched(incident.app, incident.interventions[index]!)), verdict, ...testedAll(results) })),
    isolation: shown.isolation, outcome: "diagnosed", problems: [], cleanedUp: true,
  }, {
    sourceInstance: given.ids.instance, sourceContinuity: MARKS, counterfactuals, remembered: 0, charged: counterfactuals.length, mostBranchesAtOnce: shown.replays.mostAtOnce,
    cleanup: { removed: Array.from({ length: shown.cleanup.removed }, (_, index) => `${given.ids.machine}${index}`), left: [] },
  }, change);
}

/** The vase. An earlier version wrote the same with one replay for each test, and without saying so. */
export function ordersFrom(projection: Projection, given: MadeUp, change: (report: Any) => void = () => {}, { strict = true } = {}): DiagnosisReport {
  const { moment: { open, idle, read, statement, written }, unrepaired } = projection.postgres;
  const moment = {
    "request-under-way": [{ key: "order:O-101:stock-read", task: "order O-101" }],
    "stock-it-has-read": [{ gate: "order:O-101:stock-read", task: "order O-101", seen: read }],
    "transaction-is-open": { [open]: "idle in transaction", [idle]: "idle" },
    "its-last-statement": statement,
    "nothing-of-it-is-written": written,
    stock: { BOWL: 5, MUG: 12, PLATE: 8, VASE: 1 },
  };
  return diagnosed("orders", projection, given, { moment, unrepaired, unlike: "other-failure", strict }, change);
}

/** The held lamp. Only version 7 has it. */
export function holdsFrom(projection: Projection, given: MadeUp, change: (report: Any) => void = () => {}): DiagnosisReport {
  const { moment: { order, sku, held, onHand }, unrepaired } = projection.holds;
  const moment = {
    "request-under-way": [{ key: `order:${order}:card`, task: `checkout ${order}` }],
    "card-is-being-checked": [{ gate: `order:${order}:card`, task: `checkout ${order}`, seen: { order, status: "pending" } }],
    "the-last-one-is-held": [{ order_id: order, sku, quantity: held }],
    "no-transaction-is-open": { "shop-1": "idle", "shop-2": "idle" },
    "on-hand": onHand,
    invariants: [],
  };
  return diagnosed("holds", projection, given, { moment, unrepaired, unlike: "clean", strict: true }, change);
}

/** The two ends of the recording, and nothing between them. */
export function reproductionFrom({ incidents, audited }: Projection, given: MadeUp, change: (report: Any) => void = () => {}): DiagnosisReport {
  const all = incidents.find(({ id }) => id === "orders")!.events.map(({ id }) => id);
  const { body } = base("orders", given);
  const counterfactuals = replayed(given, [
    ...Array.from({ length: audited.clean }, () => ({ purpose: "baseline", kept: [], verdict: "clean" })),
    ...Array.from({ length: audited.reproduces }, () => ({ purpose: "confirm", kept: all, verdict: "reproduces" })),
  ]);
  return seal(given, { ...body, captured: { fingerprint: "f".repeat(64), suspended: ["order O-101"], checks: [], continuity: NAMES }, claim: "reproduces", outcome: "inconclusive", problems: ["the search ended early: the budget of 4 replays is used up"], cleanedUp: true }, {
    sourceInstance: given.ids.instance, sourceContinuity: MARKS, counterfactuals, mostBranchesAtOnce: 1,
    cleanup: { removed: Array.from({ length: audited.cleanup.removed }, (_, index) => `${given.ids.machine}${index}`), left: [] },
  }, change);
}
