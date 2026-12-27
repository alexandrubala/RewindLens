// Whole diagnoses on MOCK: real processes on this computer, forks rebuilt by replay. No machine and no memory capture.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { diagnose, type DiagnosisOptions } from "../../src/causal/diagnosis.ts";
import type { Lab } from "../../src/causal/lab.ts";
import { counterfactualTable, formatDiagnosis, isIntact, sealDiagnosis } from "../../src/causal/report.ts";
import type { Trace } from "../../src/causal/trace.ts";
import { eventStream, type ForkLabEvent } from "../../src/experiment/events.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";

/** The same lab with some of its methods replaced, to make infrastructure misbehave. */
const alteredLab = (lab: Lab, changes: Partial<Lab>): Lab => ({
  info: lab.info,
  forks: lab.forks,
  start: (...args) => lab.start(...args),
  capture: (...args) => lab.capture(...args),
  fork: (...args) => lab.fork(...args),
  send: (...args) => lab.send(...args),
  release: (...args) => lab.release(...args),
  cleanup: () => lab.cleanup(),
  ...changes,
});

const traceOf = (id: string): Trace => readTrace(tracePath(id));
/** A trace cut down to what a test is about, so that it takes a few replays. */
const only = (trace: Trace, ...ids: string[]): Trace => ({ ...trace, events: trace.events.filter(({ id }) => ids.includes(id)) });

/**
 * For the tests that need every replay of a long search. They ask what it comes to and not how fast, and on a hosted runner
 * the minute that the others get was not enough. It still ends by itself, before the test is given up.
 */
const LONG_MS = 300_000;
const LONG = { timeout: LONG_MS + 60_000 };

async function run(id: string, options: Partial<DiagnosisOptions> = {}) {
  const events: ForkLabEvent[] = [];
  const lab = options.lab ?? new MockLab();
  const result = await diagnose({
    lab,
    incident: incidentOf(id),
    trace: traceOf(id),
    emit: eventStream({ runId: "test", provider: lab.info }, [(event) => events.push(event)]),
    concurrency: 2,
    maxRuns: 400,
    maxMs: 60_000,
    execTimeoutMs: 20_000,
    exact: false,
    ...options,
  });
  const info = { id: "test", startedAt: "", durationMs: 0, maxParallel: 2, node: "", platform: "" };
  return { ...result, events, report: sealDiagnosis(info, result.body, result.evidence) };
}

describe("diagnosis on MOCK", { concurrency: 3 }, () => {
  test("checkout: 13 events come down to the 3 that charge twice, and nothing shorter does", LONG, async () => {
    const { body, evidence, report, events } = await run("checkout", { exact: true, concurrency: 4, maxMs: LONG_MS });
    assert.deepEqual([body.outcome, body.claim, body.problems], ["diagnosed", "global-minimum", []]);
    assert.deepEqual(body.search!.witness, ["e03", "e06", "e09"]);
    assert.deepEqual(body.search!.oneMinimal.deletions.map(({ removed, verdict, runs }) => [removed.join("+"), verdict, runs]), [["e03", "invalid", 2], ["e06+e09", "clean", 2], ["e09", "clean", 2]]);
    assert.equal(body.search!.exact!.exhaustedThrough, 2);
    assert.deepEqual(body.captured!.suspended, ["checkout of O-1001 by customer-a"]);
    assert.match(body.timeline!.at(-1)!.notes.join(), /the gateway takes 4200 for O-1001#2/);

    // The very same events, and even those that can happen there, do nothing to a process that was just started.
    assert.equal(body.reset!.strict.verdict, "invalid");
    assert.deepEqual([body.reset!.lenient.verdict, body.reset!.lenient.skipped], ["clean", ["e03"]]);
    assert.deepEqual([body.reset!.recorded.verdict, body.reset!.recorded.skipped], ["clean", ["e03", "e08"]]);
    assert.deepEqual(body.isolation, { sourceUnchanged: true, bystanderUnchanged: true });

    // Two of the plausible repairs would have passed: one as a clean test, one on the recording.
    const table = Object.fromEntries(body.interventions.map((each) => [each.id, [each.verdict, each.witness.pass, each.recorded.pass, each.ordinary.pass, each.cleanRoom.pass]]));
    assert.deepEqual(table, {
      "reuse-unknown-reference": ["fixes", true, true, true, true],
      "look-again-before-charging": ["does-not-fix", false, true, true, false],
      "one-reference-per-order": ["does-not-fix", false, false, true, true],
      "one-charge-per-customer-and-price": ["regression", true, false, false, false],
    });
    assert.equal(body.unrepaired!.sound, true);

    // Every replay had a process of its own, started as captured, and left nothing.
    const searched = evidence.counterfactuals.filter(({ purpose }) => ["baseline", "confirm", "reduce", "recheck", "exact"].includes(purpose));
    assert.ok(searched.every(({ startedAsCaptured, seed, cleanup, broken, verdict }) => startedAsCaptured && seed === 7 && cleanup.left.length === 0 && (broken !== null) === (verdict !== "invalid")));
    const instances = evidence.counterfactuals.map(({ instance }) => instance);
    assert.equal(new Set([...instances, evidence.sourceInstance]).size, instances.length + 1);
    assert.ok(evidence.mostBranchesAtOnce <= 4);
    assert.equal(evidence.cleanup.removed.length, evidence.counterfactuals.length + 2);
    assert.deepEqual(evidence.cleanup.left, []);

    assert.deepEqual([body.provider.live, body.provider.capturesMemory, body.forks], [false, false, "rebuilt"]);
    assert.ok(events.every(({ live }) => !live));
    assert.match(formatDiagnosis(report), /DIAGNOSED, not live/);
    assert.equal(counterfactualTable(report).split("\n").filter((line) => /^\| \d+ \|/.test(line)).length, evidence.counterfactuals.length);
    assert.equal(isIntact(report), true);
    assert.equal(isIntact({ ...report, evidence: { ...evidence, remembered: -1 } }), false);
  });

  test("inventory: the same engine finds a stale refresh, two buyers and one commit", LONG, async () => {
    const { body, evidence } = await run("inventory", { concurrency: 4, maxMs: LONG_MS });
    assert.deepEqual([body.outcome, body.claim, body.search!.exact], ["diagnosed", "1-minimal", null]);
    assert.deepEqual(body.search!.witness!.slice(0, 3), ["i03", "i05", "i07"]);
    assert.equal(body.search!.witness!.length, 4);
    assert.deepEqual([body.reset!.strict.verdict, body.reset!.lenient.verdict, body.reset!.recorded.verdict], ["invalid", "clean", "clean"]);
    // The refresh that is suspended in the captured process goes on in the old code, so repairing refreshes is too late for it.
    assert.deepEqual(Object.fromEntries(body.interventions.map(({ id, verdict, cleanRoom }) => [id, [verdict, cleanRoom.pass]])), {
      "check-units-on-write": ["fixes", true],
      "drop-late-refresh": ["does-not-fix", true],
      "refuse-while-refreshing": ["regression", true],
    });
    assert.deepEqual(evidence.cleanup.left, []);
  });

  test("conclusions and their digest are the same at any concurrency, and with any seed the verdicts are", LONG, async () => {
    const trace = only(traceOf("inventory"), "i03", "i05", "i06", "i07", "i09");
    const same = { trace, incident: { ...incidentOf("inventory"), interventions: [] }, maxMs: LONG_MS };
    const [one, four, other] = await Promise.all([run("inventory", { ...same, concurrency: 1 }), run("inventory", { ...same, concurrency: 4 }), run("inventory", { ...same, trace: { ...trace, seed: 5 } })]);
    assert.equal(one.report.digest, four.report.digest);
    assert.notEqual(one.report.evidenceDigest, four.report.evidenceDigest);
    assert.notEqual(other.report.digest, one.report.digest);
    assert.deepEqual(other.body.search!.witness, one.body.search!.witness);
  });

  test("a trace that does not give the failure is answered as such, with nothing repaired", async () => {
    const without = await run("checkout", { trace: only(traceOf("checkout"), "e01", "e03", "e06", "e08") });
    assert.deepEqual([without.body.outcome, without.body.claim, without.body.interventions], ["not-reproduced", "none", []]);
    assert.match(without.body.problems.join(), /the full trace is "clean"/);
    const other = await run("checkout", { trace: { ...only(traceOf("checkout"), "e03", "e06", "e09"), failure: { invariant: "one-charge-per-order", subject: "O-1001", found: 3 } } });
    assert.equal(other.body.outcome, "not-reproduced");
    assert.match(other.body.problems.join(), /"other-failure".*one-charge-per-order of O-1001, found 2/);
    const unknown = await run("checkout", { trace: { ...traceOf("checkout"), events: [{ id: "x", action: "nobody.knows", deps: [], args: {} }] } });
    assert.match(unknown.body.problems.join(), /"invalid".*knows no action nobody\.knows/);
  });

  test("an application that throws, or is not deterministic, proves nothing", async () => {
    const incident = incidentOf("checkout");
    const trace = only(traceOf("checkout"), "e03", "e06", "e09");
    const throws = { ...incident, app: incident.app.replace('note(`the gateway takes ${amount} for ${reference}`);', 'if (reference === "O-1001#2") throw new Error("disk full");') };
    const thrown = await run("checkout", { incident: throws, trace });
    assert.deepEqual([thrown.body.outcome, thrown.body.claim], ["inconclusive", "none"]);
    assert.match(thrown.body.problems.join(), /the application threw.*disk full/);
    // The money was taken twice before it threw. That still does not count.
    assert.ok(thrown.evidence.counterfactuals.every(({ verdict }) => verdict !== "reproduces"));

    const random = { ...incident, app: incident.app.replace('note(`the gateway takes ${amount} for ${reference}`);', 'if (reference === "O-1001#2") state.gateway.charges.at(-1).at = Math.random();') };
    const { body } = await run("checkout", { incident: random, trace });
    assert.deepEqual([body.outcome, body.claim], ["inconclusive", "none"]);
    assert.match(body.problems.join(), /not deterministic/);
  });

  test("a source that is not in the middle of anything is not captured", async () => {
    const incident = incidentOf("checkout");
    const { body, evidence } = await run("checkout", { incident: { ...incident, warmUp: incident.warmUp.slice(0, 3) } });
    assert.equal(body.outcome, "inconclusive");
    assert.match(body.problems.join(), /not in the middle of what it should be: money-taken/);
    assert.deepEqual([evidence.counterfactuals, evidence.cleanup.left], [[], []]);
  });

  test("failing infrastructure is tried again, and never becomes a finding", async (t) => {
    const trace = only(traceOf("checkout"), "e03", "e05", "e06", "e09");
    const incident = { ...incidentOf("checkout"), interventions: [] };
    await t.test("one failed fork", async () => {
      const lab = new MockLab();
      let forks = 0;
      const flaky = alteredLab(lab, { fork: (point, name) => (++forks === 4 ? Promise.reject(new Error("no worker has room")) : lab.fork(point, name)) });
      const { body, evidence } = await run("checkout", { lab: flaky, trace, incident });
      assert.deepEqual([body.outcome, body.claim], ["diagnosed", "1-minimal"]);
      const failed = evidence.counterfactuals.filter(({ verdict }) => verdict === "inconclusive");
      assert.deepEqual(failed.map(({ reason, broken, branch }) => [reason, broken, branch.id]), [["no worker has room", null, null]]);
    });
    await t.test("no fork at all", async () => {
      const { body, evidence } = await run("checkout", { lab: alteredLab(new MockLab(), { fork: () => Promise.reject(new Error("no worker has room")) }), trace, incident });
      assert.deepEqual([body.outcome, body.claim, body.problems], ["inconclusive", "none", ["no worker has room"]]);
      assert.deepEqual(evidence.cleanup.left, []);
    });
    await t.test("answers that are not the replay's own", async () => {
      const lab = new MockLab();
      let sent = 0;
      const garbled = alteredLab(lab, {
        send: async (...args) => {
          const ran = await lab.send(...args);
          return ++sent > 2 ? { ...ran, stdout: ran.stdout.replace(/REWIND-REPLAY \S+/, "REWIND-REPLAY another") } : ran;
        },
      });
      const { body } = await run("checkout", { lab: garbled, trace, incident });
      assert.equal(body.outcome, "inconclusive");
      assert.match(body.problems.join(), /expected one answer from .*, found 0/);
    });
  });

  test("a branch that cannot be removed ends the search at once, and is reported", async () => {
    const lab = new MockLab();
    let released = 0;
    const leaky = alteredLab(lab, {
      release: (name) => (++released === 3 ? Promise.resolve({ removed: [], left: [{ id: name, why: "it is held" }] }) : lab.release(name)),
    });
    const { body, evidence } = await run("checkout", { lab: leaky, concurrency: 1 });
    assert.equal(body.outcome, "inconclusive");
    assert.match(body.problems.join(), /could not be removed, so no more branches were made: it is held/);
    assert.equal(evidence.counterfactuals.length, 3);
    // The last cleanup got it after all.
    assert.deepEqual(evidence.cleanup.left, []);
  });

  test("stopping ends the replays, removes every branch, and claims nothing", async () => {
    const stop = new AbortController();
    const lab = new MockLab();
    let forks = 0;
    const watched = alteredLab(lab, {
      fork: (point, name) => {
        if (++forks === 6) stop.abort(new Error("the run was stopped"));
        return lab.fork(point, name);
      },
    });
    const { body, evidence } = await run("checkout", { lab: watched, signal: stop.signal });
    assert.equal(body.outcome, "inconclusive");
    assert.ok(body.claim === "none" || body.claim === "reproduces");
    assert.match(body.problems.join(), /the run was stopped/);
    assert.ok(forks <= 7);
    assert.deepEqual(evidence.cleanup.left, []);
    assert.deepEqual(await lab.cleanup(), { removed: [], left: [] });
  });

  test("a budget that runs out leaves a witness without a claim", async () => {
    const { body, evidence } = await run("checkout", { maxRuns: 8 });
    assert.deepEqual([body.outcome, body.claim, body.interventions], ["inconclusive", "reproduces", []]);
    assert.match(body.problems.join(), /the budget of 8 replays is used up/);
    assert.equal(evidence.counterfactuals.length, 8);
  });
});
