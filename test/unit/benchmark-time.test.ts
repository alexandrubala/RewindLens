// What time does to a benchmark, on a clock that moves only when a test says so. In a file of its own, because the clock and
// the timers of the whole process are replaced. Nothing here is measured.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { benchmark, type BenchmarkOptions } from "../../src/benchmark/benchmark.ts";
import { sealBenchmark } from "../../src/benchmark/report.ts";
import { diagnose } from "../../src/causal/diagnosis.ts";
import type { Lab } from "../../src/causal/lab.ts";
import { digestOf } from "../../src/core/canonical.ts";
import type { Emit } from "../../src/experiment/events.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { inProcess, RUN } from "../support/page.ts";

const LIMIT = 60_000;
const incident = incidentOf("payouts");
const trace = readTrace(tracePath("payouts"));

/** Stops the clock, and gives back what moves it on. */
function clock(t: TestContext): (ms: number) => void {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return (ms) => {
    now += ms;
    t.mock.timers.tick(ms);
  };
}

async function run(emit: Emit, options: Partial<BenchmarkOptions> = {}) {
  const labs: Lab[] = [];
  const open = () => {
    const lab = inProcess();
    labs.push(lab);
    return lab;
  };
  const { info, forks } = inProcess();
  const { body, evidence } = await benchmark({
    source: { info, forks, open }, incident, trace, workloads: [0, 50], pairs: 1, parallel: 2, maxMs: LIMIT, execTimeoutMs: 20_000, emit, ...options,
  });
  return { body, evidence, labs, digest: sealBenchmark(RUN, body, evidence).digest };
}

test("the time that went by is in no digest: each plan has that of the diagnosis under the declared limit", async (t) => {
  const pass = clock(t);
  // Before the first plan and after each. One run in which no time passes at all, as when the clock happens to line up.
  const after = (ms: number) => run((type) => void (["benchmark.started", "benchmark.planned"].includes(type) && pass(ms)));
  const [none, some, much] = [await after(0), await after(16), await after(15_000)];
  for (const { body } of [none, some, much]) assert.deepEqual([body.outcome, body.settings.maxMs, body.plans.length], ["measured", LIMIT, 2]);
  assert.deepEqual([some.digest, much.digest], [none.digest, none.digest]);

  // It is the digest of a whole diagnosis, which anyone can make again, and not of a part of one.
  for (const { workload, diagnosisDigest } of much.body.plans) {
    const { body } = await diagnose({
      lab: inProcess(), incident: { ...incident.workload!.at(workload!), interventions: [] }, trace, emit: () => {},
      concurrency: 4, maxRuns: 400, maxMs: LIMIT, execTimeoutMs: 20_000, exact: false,
    });
    assert.equal(diagnosisDigest, digestOf(body));
  }
});

test("all plans share one limit: the second gets what the first has left, and stops when that is used up", async (t) => {
  const pass = clock(t);
  let plans = 0;
  let replays = 0;
  const { body, evidence, labs } = await run((type) => {
    if (type === "benchmark.planned" && ++plans === 1) pass(LIMIT - 1);
    if (type === "counterfactual.finished" && plans === 1 && ++replays === 3) pass(1);
  });
  assert.deepEqual([body.outcome, body.plans.map(({ workload }) => workload), evidence.samples], ["inconclusive", [0], []]);
  assert.match(body.problems.join(), /the time limit of 60000 ms ended it while planning/);
  // Of two at once, the other may have been under way.
  assert.ok(replays >= 3 && replays <= 4, `${replays} replays`);
  assert.deepEqual([body.cleanedUp, evidence.cleanup.left], [true, []]);
  for (const lab of labs) assert.deepEqual(await lab.cleanup(), { removed: [], left: [] });
});

test("with no time left, the next plan makes no machine", async (t) => {
  const pass = clock(t);
  let sources = 0;
  const { body } = await run((type) => {
    if (type === "source.provisioned") sources++;
    if (type === "benchmark.planned") pass(LIMIT);
  });
  assert.deepEqual([body.outcome, body.plans.length, sources], ["inconclusive", 1, 1]);
  assert.match(body.problems.join(), /the time limit of 60000 ms ended it while planning/);
});

test("a limit that is reached while measuring lets the pair finish, and nothing comes after it", async (t) => {
  const pass = clock(t);
  let count = 0;
  // Used up in the middle of the first of two pairs.
  const { body, evidence, labs } = await run((type) => void (type === "sample.finished" && ++count === 1 && pass(LIMIT)), { workloads: [50], pairs: 2 });
  assert.equal(body.outcome, "inconclusive");
  assert.deepEqual(body.problems, ["the time limit of 60000 ms ended it after 2 samples"]);
  assert.deepEqual(evidence.samples.map(({ pair, arm, problem }) => [pair, arm, problem]), [[1, "fork", null], [1, "restart", null]]);
  assert.deepEqual(evidence.summary.map(({ total }) => total.n), [1, 1]);
  for (const lab of labs) assert.deepEqual(await lab.cleanup(), { removed: [], left: [] });
});
