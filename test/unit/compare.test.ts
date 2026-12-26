// Whether two diagnoses say the same, say different things, or cannot be compared at all.
import assert from "node:assert/strict";
import { test } from "node:test";
import { compareDiagnoses } from "../../src/causal/compare.ts";
import { diagnose, type DiagnosisBody, type DiagnosisEvidence, type DiagnosisOptions } from "../../src/causal/diagnosis.ts";
import { sealDiagnosis } from "../../src/causal/report.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";

const run = { id: "run-1", startedAt: "2026-01-01T00:00:00.000Z", durationMs: 1, maxParallel: 4, node: "v22", platform: "test" };
const whole = readTrace(tracePath("checkout"));
// Four events are enough for a witness, and few enough to do this often.
const trace = { ...whole, events: whole.events.filter(({ id }) => ["e01", "e03", "e05", "e06", "e09"].includes(id)) };
const made = async (changes: Partial<DiagnosisOptions> = {}) => {
  const { body, evidence } = await diagnose({ lab: new MockLab(), incident: incidentOf("checkout"), trace, emit: () => {}, concurrency: 4, maxRuns: 100, maxMs: 60_000, execTimeoutMs: 10_000, exact: false, ...changes });
  return sealDiagnosis(run, body, evidence);
};
type Made = Awaited<ReturnType<typeof made>>;
const changed = ({ body, evidence }: Made, changes: { body?: Partial<DiagnosisBody>; evidence?: Partial<DiagnosisEvidence> }) => sealDiagnosis(run, { ...body, ...changes.body }, { ...evidence, ...changes.evidence });
/** As one from before the budget was charged in an order of its own. */
const before = (report: Made): Made => {
  const { charged: _charged, ...evidence } = report.evidence;
  return sealDiagnosis(run, report.body, evidence);
};

const finished = await made();

test("a diagnosis that its budget ends has one digest at any concurrency, and no more branches than the budget", async () => {
  const most = finished.evidence.charged!;
  assert.ok(finished.body.outcome === "diagnosed" && most > 8);
  for (const maxRuns of [3, 5, 6, 8, most - 1, most]) {
    const all = await Promise.all([1, 2, 3, 4].map((concurrency) => made({ concurrency, maxRuns })));
    assert.equal(new Set(all.map(({ digest }) => digest)).size, 1, `budget ${maxRuns}`);
    for (const { body, evidence } of all) {
      assert.equal(body.search!.stopped === null, maxRuns === most, `budget ${maxRuns}`);
      assert.ok(evidence.counterfactuals.filter(({ purpose }) => !["reset", "control", "intervention"].includes(purpose)).length <= maxRuns);
    }
  }
});

test("the same conclusions are the same, and a real difference is one", async () => {
  assert.deepEqual(compareDiagnoses(finished, finished), { result: "same" });
  const { interventions, search } = finished.body;
  for (const [changes, where] of [
    [{ interventions: interventions.map((each, index) => (index === 0 ? { ...each, verdict: each.verdict === "fixes" ? ("regression" as const) : ("fixes" as const) } : each)) }, "interventions"],
    [{ search: { ...search!, reductions: search!.reductions.slice(1) } }, "search.reductions"],
    [{ captured: { ...finished.body.captured!, fingerprint: "0".repeat(64) } }, "captured"],
    [{ incident: { ...finished.body.incident, appSha256: "0".repeat(64) } }, "incident"],
    [{ isolation: { sourceUnchanged: false, bystanderUnchanged: true } }, "isolation"],
  ] as const) {
    const compared = compareDiagnoses(changed(finished, { body: changes }), finished);
    assert.ok(compared.result === "different" && compared.in.includes(where), `${where}: ${JSON.stringify(compared)}`);
  }
  // Two that both came to their end, with nothing named above in which they differ.
  assert.deepEqual(compareDiagnoses(changed(finished, { body: { problems: ["another one"] } }), finished), { result: "different", in: ["problems"] });
});

test("a run that the clock ended is not comparable, unless it contradicts the other", async () => {
  // The clock is what differs from one computer to the next. So this is made up from one that was cut short by its budget.
  const cut = await made({ maxRuns: 8 });
  const outOfTime = changed(cut, { body: { settings: finished.body.settings, search: { ...cut.body.search!, stopped: { by: "time", why: "the limit of 60000 ms is used up" } } } });
  const compared = compareDiagnoses(finished, outOfTime);
  assert.ok(compared.result === "not-comparable" && /the new run ran out of time/.test(compared.why.join()), JSON.stringify(compared));
  assert.ok(compareDiagnoses(outOfTime, finished).result === "not-comparable");
  // It was cut short as well, but what it had found by then is something else.
  const otherwise = changed(outOfTime, { body: { search: { ...outOfTime.body.search!, fullTrace: "clean" } } });
  assert.deepEqual(compareDiagnoses(finished, otherwise), { result: "different", in: ["search.fullTrace"] });
});

test("a replay without an answer is no difference, and no confirmation", () => {
  const [first, ...rest] = finished.evidence.counterfactuals;
  const [tried, ...others] = finished.body.interventions;
  const lost = changed(finished, { body: { outcome: "inconclusive", interventions: [{ ...tried!, verdict: "inconclusive" }, ...others] }, evidence: { counterfactuals: [{ ...first!, verdict: "inconclusive", reason: "the replay took longer than 10000 ms" }, ...rest] } });
  const compared = compareDiagnoses(finished, lost);
  assert.ok(compared.result === "not-comparable" && /the new run has 1 replay without an answer/.test(compared.why.join()), JSON.stringify(compared));
});

test("an older report whose budget ran out is compared, and called not comparable only when it stopped elsewhere", async () => {
  const [now, further] = [await made({ maxRuns: 5 }), await made({ maxRuns: finished.evidence.charged! - 1 })];
  assert.notDeepEqual(now.body.search!.oneMinimal, further.body.search!.oneMinimal);
  assert.deepEqual(compareDiagnoses(before(now), now), { result: "same" });
  const elsewhere = before(changed(now, { body: { search: { ...further.body.search!, stopped: now.body.search!.stopped } } }));
  const compared = compareDiagnoses(elsewhere, now);
  assert.ok(compared.result === "not-comparable" && /from before budgets ended a search at the same place/.test(compared.why.join()), JSON.stringify(compared));
  // The same report as a new one: then the place where it stopped is a finding, and another one a difference.
  assert.equal(compareDiagnoses(changed(elsewhere, { evidence: { charged: 5 } }), now).result, "different");
});
