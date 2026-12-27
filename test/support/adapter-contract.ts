// What every adapter has to keep, whatever runs behind it. The same tests for all of them, and through the same labs, the
// same diagnosis and the same search as everything else. guides/adapters.md says it in words.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { diagnose } from "../../src/causal/diagnosis.ts";
import { fingerprintOf, replay, type Branch, type Job, type Lab } from "../../src/causal/lab.ts";
import type { Trace, TraceEvent } from "../../src/causal/trace.ts";
import type { Incident } from "../../src/incidents/incident.ts";

export interface Contract {
  readonly name: string;
  readonly incident: Incident;
  readonly trace: Trace;
  readonly witness: readonly string[];
  /** An event that cannot happen from the captured state. */
  readonly impossible: TraceEvent;
  /** What the repairs come to, in order. */
  readonly verdicts: readonly string[];
  readonly lab: () => Lab;
  readonly skip?: string | false;
}

const TIMEOUT_MS = 60_000;
/** For a whole search, with every replay in a machine of its own. On a hosted runner that takes more than two minutes. */
const WHOLE_MS = 600_000;

export function keepsTheContract({ name, incident, trace, witness, impossible, verdicts, lab: open, skip = false }: Contract): void {
  const job = (events: readonly TraceEvent[], changes: Partial<Job> = {}) => ({ seed: trace.seed, events, patch: null, onInapplicable: "stop" as const, ...changes });
  const labFor = (t: TestContext): Lab => {
    const lab = open();
    t.after(async () => assert.deepEqual((await lab.cleanup()).left, []));
    return lab;
  };
  const captured = async (lab: Lab, name: string): Promise<Branch> => {
    const branch = await lab.start(name, incident.app);
    const { crash, steps } = await replay(lab, branch, job(incident.warmUp), TIMEOUT_MS);
    assert.deepEqual([crash, steps.filter(({ applied }) => !applied)], [null, []]);
    return branch;
  };

  describe(`the adapter contract: ${name}`, { concurrency: 3, skip }, () => {
    test("looking changes nothing, and finds the application in the middle of something", async (t) => {
      const lab = labFor(t);
      const branch = await captured(lab, "one");
      const [first, second] = [await replay(lab, branch, job([]), TIMEOUT_MS), await replay(lab, branch, job([]), TIMEOUT_MS)];
      assert.deepEqual(first.steps, []);
      assert.deepEqual([second.instance, second.pid, second.before, second.after], [first.instance, first.pid, first.after, first.after]);
      assert.deepEqual(incident.warm(first.after).filter(({ pass }) => !pass), []);
      assert.ok(first.after.waiting.length > 0);
    });

    test("two machines given the same events show the same, and are not each other", async (t) => {
      const lab = labFor(t);
      const [one, two] = await Promise.all(["one", "two"].map(async (name) => await replay(lab, await captured(lab, name), job(trace.events), TIMEOUT_MS)));
      assert.deepEqual([one!.steps, fingerprintOf(one!.before), fingerprintOf(one!.after)], [two!.steps, fingerprintOf(two!.before), fingerprintOf(two!.after)]);
      assert.notEqual(one!.instance, two!.instance);
      // An application that has a continuity has to have one that tells two machines apart.
      if (one!.after.continuity !== undefined) assert.notDeepEqual(one!.after.continuity, two!.after.continuity);
      assert.ok(incident.judge(one!.after).some((failure) => JSON.stringify(failure) === JSON.stringify(trace.failure)));
    });

    test("an event that cannot happen says why and changes nothing, and what comes after it is asked for", async (t) => {
      const lab = labFor(t);
      const branch = await captured(lab, "one");
      const next = trace.events.find(({ id }) => id === witness[0])!;
      const stopped = await replay(lab, branch, job([impossible, next]), TIMEOUT_MS);
      assert.deepEqual(stopped.steps.map(({ id, applied }) => [id, applied]), [[impossible.id, false]]);
      assert.ok(stopped.steps[0]!.why);
      assert.equal(fingerprintOf(stopped.after), fingerprintOf(stopped.before));
      const skipped = await replay(lab, branch, job([impossible, next], { onInapplicable: "skip" }), TIMEOUT_MS);
      assert.deepEqual(skipped.steps.map(({ applied }) => applied), [false, true]);
      assert.notEqual(fingerprintOf(skipped.after), fingerprintOf(skipped.before));
    });

    test("a repair changes the code and nothing else, and one that is no code is an error and no finding", async (t) => {
      const lab = labFor(t);
      const [branch, other] = [await captured(lab, "one"), await captured(lab, "two")];
      const { before, after, instance } = await replay(lab, branch, job([], { patch: incident.app }), TIMEOUT_MS);
      assert.deepEqual(after, before);
      assert.equal((await replay(lab, branch, job([]), TIMEOUT_MS)).instance, instance);
      await assert.rejects(replay(lab, other, job([], { patch: "this is ( no code" }), TIMEOUT_MS), /the replay in two ended with code 1/);
    });

    test("a whole diagnosis comes to the declared witness, and judges the repairs", { timeout: WHOLE_MS + 60_000 }, async (t) => {
      const lab = labFor(t);
      const { body } = await diagnose({ lab, incident, trace, emit: () => {}, concurrency: 4, maxRuns: 400, maxMs: WHOLE_MS, execTimeoutMs: TIMEOUT_MS, exact: false });
      assert.deepEqual(body.problems, []);
      assert.deepEqual([body.outcome, body.claim, body.search!.witness], ["diagnosed", "1-minimal", witness]);
      assert.ok(body.search!.oneMinimal.deletions.every(({ runs, verdict }) => runs === 2 && verdict !== "reproduces" && verdict !== "inconclusive"));
      assert.deepEqual(body.interventions.map(({ verdict }) => verdict), verdicts);
      assert.deepEqual([body.isolation, body.cleanedUp], [{ sourceUnchanged: true, bystanderUnchanged: true }, true]);
    });
  });
}
