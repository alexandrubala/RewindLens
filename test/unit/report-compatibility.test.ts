// Reports before and after there were adapters: the viewer, which was not changed for them, opens the new ones, and those of
// the applications there were before hold nothing new.
import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnose } from "../../src/causal/diagnosis.ts";
import { formatDiagnosis, isIntact, sealDiagnosis, type DiagnosisReport } from "../../src/causal/report.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";
import { diagnosisOf, model, openPage } from "../support/page.ts";
import { tallyAdapter, tallyIncident, tallyTrace } from "../support/tally/tally.ts";

const run = { id: "run-1", startedAt: "2026-01-01T00:00:00.000Z", durationMs: 1, maxParallel: 4, node: "v22", platform: "test", image: { reference: "registry.example/guest", digest: null } };

test("the viewer opens a report from another adapter, with a continuity and an image in it, and counts the same", async () => {
  const { body, evidence } = await diagnose({ lab: new MockLab(tallyAdapter), incident: tallyIncident, trace: tallyTrace, emit: () => {}, concurrency: 4, maxRuns: 200, maxMs: 60_000, execTimeoutMs: 10_000, exact: true });
  const report = JSON.parse(JSON.stringify(sealDiagnosis(run, body, evidence))) as DiagnosisReport;
  assert.ok(isIntact(report));
  assert.deepEqual([report.body.incident.adapter, report.body.captured!.continuity, Object.keys(report.evidence.sourceContinuity!)], ["tally", ["born", "drafts"], ["born", "drafts"]]);
  assert.equal(model.read(JSON.stringify(report)).intact, true);
  assert.deepEqual([body.claim, model.recount(report).none, model.recount(report).needed], ["global-minimum", true, true]);
  const page = openPage();
  page.take([{ name: "tally.json", source: JSON.stringify(report) }]);
  assert.equal(page.problems.textContent, "");
  assert.match(page.text(), /MOCK/);
});

test("a report on one of the first applications has no field that was not there before", async () => {
  const report = await diagnosisOf("checkout", {});
  assert.deepEqual(Object.keys(report.body.incident).filter((key) => key === "adapter"), []);
  assert.ok(!("continuity" in report.body.captured!) && !("sourceContinuity" in report.evidence));
  assert.ok(report.evidence.counterfactuals.every((each) => !("continuity" in each)));
  assert.doesNotMatch(formatDiagnosis(report), /Continuity|Adapter/i);
});
