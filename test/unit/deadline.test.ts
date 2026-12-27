// The end of a piece of work, and what it does to a lab that does not keep to it. The clock is the test's.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { benchmark, overtimeOf } from "../../src/benchmark/benchmark.ts";
import { preparedBenchmark } from "../../src/benchmark/prepared.ts";
import { withinTime } from "../../src/causal/bounded-lab.ts";
import { diagnose, type DiagnosisOptions } from "../../src/causal/diagnosis.ts";
import type { Lab } from "../../src/causal/lab.ts";
import { digestOf } from "../../src/core/canonical.ts";
import { Deadline } from "../../src/core/deadline.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { inProcess } from "../support/page.ts";

const LIMIT = 60_000;
const [incident, trace] = [incidentOf("checkout"), readTrace(tracePath("checkout"))];
const never = () => new Promise<never>(() => {});

function clock(t: TestContext): (ms: number) => void {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return (ms) => ((now += ms), t.mock.timers.tick(ms));
}
/** Lets all that can go on without the clock go on, and moves the clock whenever nothing does. */
async function until<Result>(work: Promise<Result>, pass: (ms: number) => void, step = 1000): Promise<Result> {
  let over = false;
  void work.then(() => (over = true), () => (over = true));
  while (!over) {
    for (let turn = 0; turn < 20 && !over; turn++) await new Promise((next) => setImmediate(next));
    if (!over) pass(step);
  }
  return await work;
}
const diagnosed = (lab: Lab, options: Partial<DiagnosisOptions> = {}) =>
  diagnose({ lab, incident, trace, emit: () => {}, concurrency: 2, maxRuns: 400, maxMs: LIMIT, execTimeoutMs: 20_000, exact: false, ...options });
/** The lab, with some of what it does done by somebody else. */
function but(lab: Lab, changed: Partial<Lab>): Lab {
  return { info: lab.info, forks: lab.forks, start: (...a) => lab.start(...a), capture: (...a) => lab.capture(...a), fork: (...a) => lab.fork(...a), send: (...a) => lab.send(...a), release: (...a) => lab.release(...a), cleanup: () => lab.cleanup(), ...changed };
}

test("a deadline holds by the clock when its timer is late, and what is part of something ends with it", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const all = new Deadline(100, { overtimeMs: 50 });
  const part = new Deadline(1000, { within: all });
  assert.deepEqual([all.left(), part.left(), all.isOver()], [150, 150, false]);
  now = 100;
  // No timer has run yet.
  assert.deepEqual([all.over.aborted, part.isOver(), all.isOver(), all.over.aborted, part.over.aborted, part.ended.aborted], [false, true, true, true, true, false]);
  assert.throws(() => part.throwIfOver(), /the time limit of 100 ms is used up/);
  now = 150;
  t.mock.timers.tick(150);
  assert.deepEqual([all.left(), part.left(), all.ended.aborted, part.ended.aborted], [0, 0, true, true]);
  // An earlier wall clock changes nothing of it: it is not asked.
  t.mock.method(Date, "now", () => 0);
  assert.ok(all.isOver());
  for (const wrong of [0, -1, Number.NaN]) assert.throws(() => new Deadline(wrong), RangeError);
});

for (const [what, changed, left] of [
  ["the start of the source", () => ({ start: never }), ["source"]],
  ["the capture", () => ({ capture: never }), ["before-incident"]],
  ["one fork of the search", (lab: Lab) => { let forks = 0; return { fork: (point, name) => (++forks === 4 ? never() : lab.fork(point, name)) }; }, ["confirm-"]],
  ["one replay", (lab: Lab) => { let sent = 0; return { send: (...a) => (++sent === 5 ? never() : lab.send(...a)) }; }, []],
  ["a fresh start after the search", (lab: Lab) => ({ start: (name, app) => (name === "source" ? lab.start(name, app) : never()) }), ["reset"]],
] as [string, (lab: Lab) => Partial<Lab>, string[]][]) {
  test(`${what} never answers: the diagnosis ends in its time, claims nothing, removes the rest, and says what may still come`, async (t) => {
    const pass = clock(t);
    const lab = inProcess();
    const { body, evidence } = await until(diagnosed(but(lab, changed(lab))), pass);
    assert.ok(performance.now() <= LIMIT + 20_000, `it took ${performance.now()} ms`);
    assert.deepEqual([body.outcome, body.isolation], ["inconclusive", null]);
    assert.ok(body.problems.length > 0);
    const names = [...evidence.cleanup.left, ...evidence.counterfactuals.flatMap(({ cleanup }) => cleanup.left)].map(({ id }) => id);
    assert.deepEqual([...new Set(names)].map((name) => left.find((each) => name.startsWith(each)) ?? name), left);
    assert.equal(body.cleanedUp, left.length === 0);
    assert.deepEqual(await lab.cleanup(), { removed: [], left: [] });
  });
}

test("what was given up and then ended is not reported as left, and a lab that cannot remove things does not go on for ever", async (t) => {
  const pass = clock(t);
  const lab = inProcess();
  const deadline = new Deadline(100);
  let refuse = (_: Error) => {};
  const bounded = withinTime(but(lab, { fork: () => new Promise((_, reject) => (refuse = reject)), cleanup: never }), deadline, { patienceMs: 50, removalMs: 500 });
  const forking = bounded.fork({ id: "p", name: "p" }, "one").catch((error: Error) => error.message);
  assert.match(String(await until(forking, pass, 10)), /forking one did not end when its time was up/);
  assert.equal(performance.now(), 150);
  // Nothing new is asked of the lab.
  await assert.rejects(bounded.start("two", ""), /the time limit of 100 ms is used up/);
  assert.match((await until(bounded.release("one"), pass, 10)).left[0]!.why, /still being made/);
  refuse(new Error("ended"));
  assert.deepEqual((await until(bounded.release("one"), pass, 10)).left, []);
  assert.deepEqual((await until(bounded.cleanup(), pass, 100)).left, [{ id: "unknown", why: "removing things came to no end within 500 ms" }]);
});

test("a command gets no longer than there is left, and none is sent after that", async (t) => {
  const pass = clock(t);
  const lab = inProcess();
  const given: number[] = [];
  const bounded = withinTime(but(lab, { send: async (_branch, _job, ms) => (given.push(ms), { code: 0, stdout: "", stderr: "", timedOut: false }) }), new Deadline(100));
  const job = { nonce: "", seed: 0, events: [], patch: null, onInapplicable: "stop" } as const;
  await bounded.send({ id: "a", name: "a" }, job, 80);
  pass(70);
  await bounded.send({ id: "a", name: "a" }, job, 80);
  pass(30);
  await assert.rejects(bounded.send({ id: "a", name: "a" }, job, 80), /time limit of 100 ms is used up/);
  assert.deepEqual(given, [80, 30]);
});

test("the fresh starts and the repairs have a limit of their own, and what it leaves out is no verdict", async () => {
  const whole = await diagnosed(inProcess());
  const { rehearsals } = whole.evidence;
  assert.equal(rehearsals, whole.evidence.counterfactuals.filter(({ purpose }) => ["reset", "control", "intervention"].includes(purpose)).length);
  assert.ok(rehearsals! > 10);
  // How much of it was used is in no digest, and neither is the limit.
  assert.equal(digestOf((await diagnosed(inProcess(), { maxRehearsals: rehearsals! })).body), digestOf(whole.body));
  for (const most of [0, 3, 5, rehearsals! - 1]) {
    const { body, evidence } = await diagnosed(inProcess(), { maxRehearsals: most });
    assert.deepEqual([body.outcome, body.cleanedUp], ["inconclusive", true], `with ${most}`);
    assert.ok(body.problems.some((problem) => problem.includes(`the limit of ${most} rehearsals is used up`)), body.problems.join("\n"));
    assert.ok(evidence.counterfactuals.filter(({ purpose }) => ["reset", "control", "intervention"].includes(purpose)).length <= most);
    // The search has its own, and had all of it.
    assert.equal(evidence.charged, whole.evidence.charged);
  }
});

test("a benchmark whose sample hangs ends after its overtime, times nothing, and removes what it can", async (t) => {
  const pass = clock(t);
  const labs: Lab[] = [];
  let measuring = false;
  const open = () => {
    const lab = inProcess();
    labs.push(lab);
    return but(lab, { send: (branch, ...rest) => (measuring && branch.name === "fork-3" ? never() : lab.send(branch, ...rest)) });
  };
  const { info, forks } = inProcess();
  const options = { incident, trace, workloads: [null], pairs: 3, parallel: 2, maxMs: LIMIT, execTimeoutMs: 20_000, emit: (type: string) => void (type === "benchmark.planned" && (measuring = true)) };
  const { body, evidence } = await until(benchmark({ source: { info, forks, open }, ...options }), pass);
  assert.ok(performance.now() <= LIMIT + overtimeOf(LIMIT) + 20_000, `it took ${performance.now()} ms`);
  assert.deepEqual([body.outcome, body.equivalent, body.cleanedUp, evidence.comparison.workloads], ["inconclusive", false, true, []]);
  assert.match(body.problems.join("\n"), /the replay in fork-3 did not end when its time was up/);
  for (const lab of labs) assert.deepEqual(await lab.cleanup(), { removed: [], left: [] });
});

test("a disk whose preparing hangs is given up in the same time, and nothing is measured", async (t) => {
  const pass = clock(t);
  const { info, forks } = inProcess();
  const source = { info, forks, open: inProcess, prepare: never, inspect: async () => null, remove: async () => ({ removed: [], left: [] }) };
  const { body, evidence } = await until(preparedBenchmark({ source, incident, trace, workloads: [null], pairs: 1, parallel: 2, maxMs: LIMIT, execTimeoutMs: 20_000, emit: () => {} }), pass);
  assert.ok(performance.now() <= LIMIT + overtimeOf(LIMIT) + 20_000);
  assert.deepEqual([body.outcome, evidence.samples, body.cleanedUp, evidence.removal.left.map(({ id }) => id)], ["inconclusive", [], false, ["the prepared disk"]]);
  assert.match(body.problems.join("\n"), /could not be prepared.*did not end when its time was up/);
});
