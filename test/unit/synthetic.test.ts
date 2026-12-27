// Whether data is made up cannot be measured. It is declared, or it counts as real.
import assert from "node:assert/strict";
import { test } from "node:test";
import { benchmark } from "../../src/benchmark/benchmark.ts";
import { formatBenchmark, sealBenchmark } from "../../src/benchmark/report.ts";
import { diagnose } from "../../src/causal/diagnosis.ts";
import { formatDiagnosis, sealDiagnosis } from "../../src/causal/report.ts";
import type { Lab } from "../../src/causal/lab.ts";
import { formatReproduction } from "../../src/causal/reproduction.ts";
import { parseTrace } from "../../src/causal/trace.ts";
import { release } from "../../src/evidence/publication.ts";
import { readTrace, tracePath, withTrace, type Incident } from "../../src/incidents/incident.ts";
import { incidentIds, incidentOf } from "../../src/incidents/index.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";
import { inProcess, openPage, RUN } from "../support/page.ts";

const ours = incidentOf("inventory");
const recording = readTrace(tracePath("inventory"));
const { synthetic: _declared, ...undeclared } = ours;
const diagnosisOf = async (incident: Incident, lab: Lab = inProcess()) => {
  const { body, evidence } = await diagnose({ lab, incident, trace: recording, emit: () => {}, concurrency: 4, maxRuns: 400, maxMs: 60_000, execTimeoutMs: 10_000, exact: false });
  return sealDiagnosis({ ...RUN, id: "20260101T000000Z-0123abcd" }, body, evidence);
};

test("the incidents of this repository declare it, and their recordings go with them, whole or in part", () => {
  for (const id of incidentIds) {
    const [incident, trace] = [incidentOf(id), readTrace(tracePath(id))];
    assert.equal(incident.synthetic, true, id);
    assert.equal(withTrace(incident, trace, trace).synthetic, true, id);
    assert.equal(withTrace(incident, { ...trace, seed: 1, events: trace.events.slice(0, 2) }, trace).synthetic, true, id);
  }
});

test("a trace of somebody's own counts as real data until it says otherwise, and no word of it helps an undeclared application", () => {
  const { events } = recording;
  const real = [{ ...recording, title: "What happened to Jane Example" }, { ...recording, events: [{ ...events[0]!, args: { ...events[0]!.args, customer: "jane" } }, ...events.slice(1)] }];
  for (const trace of real) {
    assert.equal(withTrace(ours, trace, recording).synthetic, false);
    assert.equal(withTrace(ours, { ...trace, synthetic: true }, recording).synthetic, true);
  }
  assert.equal(withTrace(ours, { ...recording, synthetic: false }, recording).synthetic, false);
  assert.equal(withTrace(undeclared, { ...recording, synthetic: true }, recording).synthetic, false);
  assert.equal("synthetic" in parseTrace(recording), false);
  assert.equal(parseTrace({ ...recording, synthetic: false }).synthetic, false);
  assert.throws(() => parseTrace({ ...recording, synthetic: "yes" }), /whether it is synthetic has to be true or false/);
});

test("an incident without the declaration is called synthetic nowhere: not in a report, not in a summary, not on the page", async () => {
  const [report, declared] = await Promise.all([diagnosisOf(undeclared), diagnosisOf(ours)]);
  assert.deepEqual([report.body.incident.synthetic, declared.body.incident.synthetic], [false, true]);
  for (const format of [formatDiagnosis, formatReproduction]) {
    assert.match(format(report), /^Incident +The last console is sold twice \(not declared synthetic\)$/m);
    assert.match(format(declared), /^Incident +The last console is sold twice \(synthetic\)$/m);
  }
  const page = (each: object) => openPage({ embedded: JSON.stringify([{ name: "diagnosis.json", source: JSON.stringify(each) }]) }).text();
  assert.match(page(report), /Not declared synthetic, so take its data for real\..*Nobody declared all of this data to be synthetic/s);
  assert.doesNotMatch(page(report), /Synthetic incident|incidents are synthetic/);
  assert.match(page(declared), /Synthetic incident\..*The incidents are synthetic\./s);
});

test("nor in a benchmark", async () => {
  const of = async (incident: Incident) => {
    const { body, evidence } = await benchmark({ source: { info: inProcess().info, forks: "rebuilt", open: inProcess }, incident, trace: recording, workloads: [null], pairs: 1, parallel: 1, maxMs: 60_000, execTimeoutMs: 10_000, emit: () => {} });
    return sealBenchmark(RUN, body, evidence);
  };
  const [real, declared] = [await of(undeclared), await of(ours)];
  assert.deepEqual([real.body.incident.synthetic, declared.body.incident.synthetic], [false, true]);
  assert.match(formatBenchmark(real), /\(not declared synthetic\)/);
  assert.match(formatBenchmark(declared), / \(synthetic\)/);
});

test("without the declaration nothing is published by itself, although every word of it is known, and the copy says so", async () => {
  const [report, declared] = await Promise.all([diagnosisOf(undeclared, new MockLab()), diagnosisOf(ours, new MockLab())]);
  const draft = release(report);
  assert.equal(draft.released, false);
  const read = release(report, draft.digest);
  assert.equal(read.released, true);
  assert.equal(JSON.parse(read.text).incident.synthetic, false);
  assert.deepEqual([draft.unreviewed, release(declared).unreviewed, release(declared).released], [["nobody declared its data to be synthetic"], [], true]);
});
