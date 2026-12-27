// `--time` is one limit for a whole diagnosis: the search, the fresh starts, the repairs and the last looks. The clock is the test's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { compareDiagnoses } from "../../src/causal/compare.ts";
import { diagnose } from "../../src/causal/diagnosis.ts";
import type { Lab } from "../../src/causal/lab.ts";
import { sealDiagnosis } from "../../src/causal/report.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { diagnosisOf, inProcess, RUN } from "../support/page.ts";

const LIMIT = 60_000;
type Row = { purpose: string };

/** A diagnosis whose time is up right after the first event that `when` holds for. */
async function upAfter(t: { mock: { timers: { enable: (options: object) => void; tick: (ms: number) => void; reset: () => void } } }, when: (type: string, data: Row) => boolean) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lab = inProcess();
  const begun: string[] = [];
  let up = false;
  const late: string[] = [];
  const counted = (name: string) => void (up ? late : begun).push(name);
  const watched: Lab = {
    info: lab.info, forks: lab.forks,
    start: (name, app) => (counted(name), lab.start(name, app)),
    fork: (point, name) => (counted(name), lab.fork(point, name)),
    send: (branch, ...rest) => {
      if (up && !late.includes(branch.name) && !begun.includes(branch.name)) late.push(`asked ${branch.name}`);
      if (up && ["source", "bystander"].includes(branch.name)) late.push(`asked ${branch.name}`);
      return lab.send(branch, ...rest);
    },
    capture: (branch, name) => lab.capture(branch, name),
    release: (name) => lab.release(name),
    cleanup: () => lab.cleanup(),
  };
  const { body, evidence } = await diagnose({
    lab: watched, incident: incidentOf("checkout"), trace: readTrace(tracePath("checkout")), concurrency: 1, maxRuns: 400, maxMs: LIMIT, execTimeoutMs: 20_000, exact: false,
    emit: (type, data) => {
      if (up || !when(type, data as Row)) return;
      up = true;
      t.mock.timers.tick(LIMIT);
    },
  });
  t.mock.timers.reset();
  assert.ok(up, "the time was never up");
  return { body, evidence, late };
}

const after = (purpose: string) => (type: string, { purpose: seen }: Row) => type === "counterfactual.finished" && seen === purpose;
for (const [what, when] of [
  ["the search", (type: string) => type === "trace.reduced"],
  ["the fresh starts", after("reset")],
  ["the rehearsals without a repair", after("control")],
  ["the repairs", after("intervention")],
  ["the last look at the source", (type: string, data: Row & { id?: string }) => type === "intervention.judged" && data.id === "one-charge-per-customer-and-price"],
] as const) {
  test(`when the time is up during ${what}, nothing more is begun, all is removed, and no diagnosis is claimed`, async (t) => {
    const { body, evidence, late } = await upAfter(t as never, when);
    assert.deepEqual(late, []);
    assert.equal(body.outcome, "inconclusive");
    assert.equal(body.isolation, null);
    assert.equal(body.problems.filter((problem) => /limit of 60000 ms is used up/.test(problem)).length, 1, body.problems.join("\n"));
    assert.equal(body.problems.length, 1, body.problems.join("\n"));
    assert.deepEqual(evidence.cleanup.left, []);
    assert.ok(body.cleanedUp);
    // And a second run that had the time is no contradiction of it.
    const [short, whole] = [sealDiagnosis(RUN, body, evidence), await diagnosisOf("checkout", { maxRuns: 400, maxMs: LIMIT })];
    assert.equal(compareDiagnoses(short, whole).result, "not-comparable");
  });
}

test("a diagnosis that is done in time does not wait for its limit", async (t) => {
  const set = t.mock.method(globalThis, "clearTimeout");
  const { body } = await diagnosisOf("checkout");
  assert.equal(body.outcome, "diagnosed");
  assert.ok(set.mock.callCount() > 0);
});
