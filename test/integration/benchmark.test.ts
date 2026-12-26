// Whole benchmarks: on MOCK, with real processes, and on SIMULATED machines behind the vendor's fake. Nothing is live, and
// no test expects anything of a time except that the parts fit into the whole.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { benchmark, type BenchmarkOptions, type LabSource } from "../../src/benchmark/benchmark.ts";
import { followsFromSamples, formatBenchmark, isIntactBenchmark, sealBenchmark } from "../../src/benchmark/report.ts";
import type { Lab } from "../../src/causal/lab.ts";
import { eventStream, type ForkLabEvent } from "../../src/experiment/events.ts";
import { readTrace, tracePath, type Incident } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";
import { labOn, simulatedApplications } from "../support/simulated-applications.ts";
import { inventory } from "../support/simulated-cluster.ts";

const mock: LabSource = { info: new MockLab().info, forks: "rebuilt", open: () => new MockLab() };

/** MOCK with some methods replaced in the labs that samples use. The first lab is the one that plans. */
const alteredMock = (change: (lab: MockLab, count: number) => Partial<Lab>): LabSource => {
  let count = 0;
  return {
    ...mock,
    open: () => {
      const lab = new MockLab();
      const changes = change(lab, count++);
      return new Proxy(lab, {
        get(from, key) {
          if (Object.hasOwn(changes, key)) return changes[key as keyof Lab];
          const value: unknown = Reflect.get(from, key, from);
          return typeof value === "function" ? value.bind(from) : value;
        },
      });
    },
  };
};

const WHOLE = readTrace(tracePath("payouts"));
/** The witness and one event of no account, for tests that are not about the trace. */
const SHORT = { ...WHOLE, events: WHOLE.events.filter(({ id }) => ["p01", "p05", "p07", "p09"].includes(id)) };

async function run(options: Partial<BenchmarkOptions> = {}) {
  const incident: Incident = options.incident ?? incidentOf("payouts");
  const events: ForkLabEvent[] = [];
  const source = options.source ?? mock;
  const result = await benchmark({
    source,
    incident,
    trace: SHORT,
    workloads: [50],
    pairs: 2,
    parallel: 3,
    // Out of reach, however busy the computer is. Limits are tested in test/unit/benchmark-time.test.ts, on a clock of their own.
    maxMs: 600_000,
    execTimeoutMs: 20_000,
    emit: eventStream({ runId: "test", provider: source.info }, [(event) => events.push(event)]),
    ...options,
  });
  const report = sealBenchmark({ id: "test", startedAt: "", durationMs: 0, maxParallel: 3, node: "", platform: "" }, result.body, result.evidence);
  return { ...result, events, report };
}

describe("benchmark", { concurrency: 3 }, () => {
  test("on MOCK both arms answer the same questions as the diagnosis, in turns, and nothing is compared", async () => {
    const { body, evidence, report, events } = await run({ trace: WHOLE, workloads: [0, 3000] });
    assert.deepEqual([body.outcome, body.equivalent, body.problems, body.cleanedUp], ["measured", true, [], true]);
    assert.deepEqual(evidence.samples.map(({ pair, workload, arm, first }) => [pair, workload, arm, first]), [
      [1, 0, "fork", true], [1, 0, "restart", false], [1, 3000, "restart", true], [1, 3000, "fork", false],
      [2, 0, "restart", true], [2, 0, "fork", false], [2, 3000, "fork", true], [2, 3000, "restart", false],
    ]);

    // From nothing to the full trace, over the witness, to each deletion. The same for every length of the warm-up.
    const [short, long] = body.plans;
    const verdicts = Object.fromEntries(short!.selections.map(({ kept, verdict }) => [kept.join(" "), verdict]));
    assert.equal(verdicts[""], "clean");
    assert.equal(verdicts[body.trace.events.map(({ id }) => id).join(" ")], "reproduces");
    assert.equal(verdicts["p05 p07 p09"], "reproduces");
    assert.deepEqual([verdicts["p07"], verdicts["p05 p09"], verdicts["p05 p07"]], ["clean", "clean", "clean"]);
    assert.deepEqual(long!.selections.map(({ kept, verdict }) => [kept, verdict]), short!.selections.map(({ kept, verdict }) => [kept, verdict]));
    assert.notEqual(long!.capturedFingerprint, short!.capturedFingerprint);

    for (const { arm, replays, ms, totalMs, cleanup, workload } of evidence.samples) {
      const { selections } = body.plans.find((plan) => plan.workload === workload)!;
      assert.deepEqual(replays.map(({ selection }) => selection), selections.map((_, index) => index));
      assert.ok(replays.every((each) => each.verdict === selections[each.selection]!.verdict && each.fingerprint === selections[each.selection]!.fingerprint));
      assert.equal(new Set(replays.map(({ instance }) => instance)).size, replays.length);
      assert.deepEqual(Object.keys(ms), arm === "fork" ? ["start", "warmUp", "capture", "cleanup"] : ["cleanup"]);
      for (const each of replays) {
        assert.deepEqual(Object.keys(each.ms), arm === "fork" ? ["fork", "replay", "release"] : ["start", "warmUp", "replay", "release"]);
        // The clock on the wall runs from before the first machine until after the last removal.
        assert.ok(Object.values(each.ms).reduce((sum, value) => sum + value, 0) <= totalMs + 1);
        assert.deepEqual([each.cleanup.removed.length, each.cleanup.left], [1, []]);
      }
      assert.deepEqual([cleanup.removed.length, cleanup.left], [arm === "fork" ? 1 : 0, []]);
    }
    assert.match(evidence.comparison.withheld!, /on MOCK/);
    assert.deepEqual(evidence.comparison.workloads, []);
    assert.ok(evidence.summary.every(({ total }) => total.n === 2 && total.median === null && total.p95 === null));
    assert.ok(events.every(({ live, provider }) => !live && provider === "mock"));

    const text = formatBenchmark(report);
    assert.match(text, /^RewindLens benchmark, NOT LIVE\n/);
    assert.match(text, /Comparison {3}withheld/);
    assert.doesNotMatch(text, /times as long/);
    assert.deepEqual([isIntactBenchmark(report), followsFromSamples(report)], [true, true]);
    // A changed sample breaks the digest. With a new digest it still does not give the figures.
    const [first, ...others] = evidence.samples;
    const forged = { ...evidence, samples: [{ ...first!, totalMs: 1 }, ...others] };
    assert.equal(isIntactBenchmark({ ...report, evidence: forged }), false);
    assert.equal(followsFromSamples(sealBenchmark(report.run, body, forged)), false);
  });

  test("its conclusions are the same each time, at any concurrency", async () => {
    const [one, two] = await Promise.all([run({ pairs: 1 }), run({ pairs: 1 })]);
    assert.equal(one.report.digest, two.report.digest);
    assert.notEqual(one.report.evidenceDigest, two.report.evidenceDigest);
    const alone = await run({ pairs: 1, parallel: 1 });
    assert.deepEqual(alone.body.plans, one.body.plans);
    assert.ok(alone.evidence.samples.every(({ arm, mostMachinesAtOnce }) => mostMachinesAtOnce === (arm === "fork" ? 2 : 1)));
  });

  test("an incident with a warm-up of its own is measured as it is, and another length is refused", async () => {
    const { body } = await run({ incident: incidentOf("checkout"), trace: readTrace(tracePath("checkout")), workloads: [null], pairs: 1 });
    assert.deepEqual([body.outcome, body.plans.map(({ workload, unit }) => [workload, unit])], ["measured", [[null, null]]]);
    await assert.rejects(run({ incident: incidentOf("checkout"), workloads: [5] }), /has no length to choose/);
  });

  test("a restart that reaches another state is no match, and is not timed as one", async () => {
    // From the second lab on, a new start is given one more event than the diagnosis saw.
    const other = alteredMock((lab, count) =>
      count === 0 ? {} : { send: (branch, job, timeoutMs) => lab.send(branch, job.events[0]?.action === "journal.is-read" ? { ...job, events: [{ ...job.events[0], args: { entries: 51 } }, ...job.events.slice(1)] } : job, timeoutMs) },
    );
    const { body, evidence } = await run({ source: other, pairs: 1 });
    assert.deepEqual([body.outcome, body.equivalent, evidence.summary], ["inconclusive", false, []]);
    assert.match(body.problems.join("\n"), /restart, pair 1, 50 journal entries: .* was warmed up to another state/);
    assert.match(body.problems.join("\n"), /fork, pair 1, 50 journal entries: source was warmed up to another state/);
  });

  test("a failed replay takes its pair out of the figures, and the outcome says so", async () => {
    const flaky = alteredMock((lab, count) => (count !== 1 ? {} : { fork: (point, name) => (name === "fork-2" ? Promise.reject(new Error("no worker has room")) : lab.fork(point, name)) }));
    const { body, evidence } = await run({ source: flaky });
    assert.deepEqual([body.outcome, body.equivalent], ["inconclusive", false]);
    assert.match(body.problems.join(), /fork, pair 1.*no worker has room/);
    assert.deepEqual(evidence.summary.map(({ arm, total }) => [arm, total.n]), [["fork", 1], ["restart", 1]]);
    assert.equal(evidence.samples.length, 4);
  });

  test("what cannot be removed ends the measuring at once", async () => {
    const leaky = alteredMock((lab, count) => (count !== 1 ? {} : { release: (name) => (name === "fork-1" ? Promise.resolve({ removed: [], left: [{ id: name, why: "it is held" }] }) : lab.release(name)) }));
    const { body, evidence } = await run({ source: leaky, parallel: 1 });
    assert.equal(body.outcome, "inconclusive");
    assert.match(body.problems.join(), /could not be removed, so nothing more was measured: it is held/);
    assert.deepEqual([evidence.samples.length, evidence.samples[0]!.replays.length], [1, 1]);
  });

  test("being stopped leaves a problem and no process", async () => {
    const stop = new AbortController();
    const labs: MockLab[] = [];
    const watched = alteredMock((lab, count) => {
      labs.push(lab);
      return count !== 2 ? {} : { start: (name, app) => (stop.abort(new Error("the run was stopped")), lab.start(name, app)) };
    });
    const { body } = await run({ source: watched, signal: stop.signal });
    assert.equal(body.outcome, "inconclusive");
    assert.match(body.problems.join(), /the run was stopped|it was stopped before/);
    for (const lab of labs) assert.deepEqual(await lab.cleanup(), { removed: [], left: [] });
  });

  test("without a diagnosis there is nothing to measure", async () => {
    const { body, evidence } = await run({ trace: { ...WHOLE, events: WHOLE.events.slice(0, 4) } });
    assert.deepEqual([body.outcome, body.plans, evidence.samples], ["inconclusive", [], []]);
    assert.match(body.problems.join(), /nothing to measure without a diagnosis: the full trace is "clean"/);
  });

  test("SIMULATED machines: forks go on as the captured process, restarts do not, and it is not live", async (t) => {
    const cluster = await simulatedApplications(t);
    const simulated: LabSource = {
      info: labOn(cluster).info,
      forks: "memory",
      open: (timed) => labOn(cluster, timed === undefined ? {} : { observe: { timed } }),
    };
    const { body, evidence, report } = await run({ source: simulated, parallel: 2 });
    assert.deepEqual([body.outcome, body.equivalent, body.provider.live], ["measured", true, false]);
    for (const { arm, replays, sourceInstance, operations, mostMachinesAtOnce } of evidence.samples) {
      if (arm === "fork") assert.ok(replays.every(({ instance }) => instance === sourceInstance));
      else assert.equal(new Set(replays.map(({ instance }) => instance)).size, replays.length);
      assert.ok(replays.every(({ branch, cleanup }) => cleanup.removed.includes(branch.id!) && cleanup.removed.includes(branch.disk!)));
      assert.equal(operations.filter(({ operation }) => operation.endsWith(arm === "fork" ? ".disk-copy" : ".image-disk")).length, replays.length);
      assert.equal(mostMachinesAtOnce, arm === "fork" ? 3 : 2);
    }
    assert.ok(cluster.most() <= 4);
    assert.match(evidence.comparison.withheld!, /simulated machines/);
    assert.match(formatBenchmark(report), /NOT LIVE/);
    assert.deepEqual(await inventory(cluster.client), []);
    // Every machine carries the run's label and has no way out, whichever arm made it.
    assert.ok(cluster.created.every(({ labels, devices }) => labels?.["forklab-run"] === "diagnosis-1" && devices.every((device) => device.kind !== "net" || device.egress === false)));
  });
});
