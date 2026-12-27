// Several requests that wait in several sessions of a real PostgreSQL at the same time. An observation counts only when all
// of them are known to wait, and not when there are just as many waiting sessions as requests.
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { httpPostgres, stateOf } from "../../src/adapters/http-postgres/adapter.ts";
import { replay, type Job } from "../../src/causal/lab.ts";
import { happens } from "../../src/incidents/incident.ts";
import { containersFor, withoutPostgres } from "../support/containers.ts";
import { ROOT } from "../support/index.ts";

const { adapter, app, config } = httpPostgres(join(ROOT, "test/support/locks"));
type Step = Parameters<typeof happens>[0][number];
const holds = (name: string, lock: string): Step => ["lock.held", { name, lock }];
const letsGo = (name: string): Step => ["lock.let-go", { name }];
const wants = (name: string, first: string, then: string, how = "at-once"): Step => ["locks.wanted", { name, first, then, how }];
/** G keeps x to itself, and R keeps y. */
const HELD = [holds("G", "x"), holds("R", "y")];

async function ask(t: TestContext, events: readonly Step[]) {
  const lab = containersFor(t, adapter);
  const job: Omit<Job, "nonce"> = { seed: 1, events: happens([...events]), patch: null, onInapplicable: "stop" };
  return await replay(lab, await lab.start("one", app), job, 60_000);
}

describe("who waits in which session", { concurrency: 3, skip: withoutPostgres }, () => {
  for (const [how, what] of [["slowly", "is still at work, and in no session at all"], ["slowly-in-the-database", "still runs a statement"]] as const) {
    test(`one request in two sessions does not pass for two requests, while the other one ${what}`, async (t) => {
      // Both wait for R. When it lets go, A waits for G in two sessions, and B waits for nothing for more than a second.
      await assert.rejects(
        ask(t, [...HELD, wants("A", "y", "x", "in-two-sessions"), wants("B", "y", "y", how), letsGo("R")]),
        /s5: the application did not come to rest within 4000 ms: 2 sessions wait for locks \(s-\d, s-\d\) and 1 request does \(A\)\. A request can use only one session at a time here/,
      );
    });
  }

  test("a request that is in two sessions from the start is refused with that reason", async (t) => {
    await assert.rejects(ask(t, [holds("G", "x"), wants("A", "y", "x", "in-two-sessions")]), /s2: .*2 sessions wait for locks \(s-\d, s-\d\) and 1 request does \(A\)/);
  });

  test("two requests that go on together, one of them slowly, are waited for until both wait again", async (t) => {
    const events = [...HELD, wants("A", "y", "x"), wants("B", "y", "x", "slowly"), letsGo("R")];
    const [once, again] = await Promise.all([ask(t, events), ask(t, events)]);
    for (const { crash, steps, after } of [once, again]) {
      assert.equal(crash, null);
      assert.deepEqual(steps.at(-1)!.notes, ['R: 200 "done"']);
      assert.deepEqual(after.waiting.map(({ key, task }) => `${task}: ${key}`), ["G: held:G", "A: database lock", "B: database lock"]);
      const { sessions } = stateOf(after, config);
      assert.deepEqual(sessions.map(({ name, state, blockedBy }) => `${name} ${state} ${(blockedBy as string[]).join()}`.trim()), ["s-1 idle in transaction", "s-2 idle", "s-3 active s-1", "s-4 active s-1", "s-5 idle", "s-6 idle"]);
    }
    assert.deepEqual(once.after.state, again.after.state);
  });

  test("and when everything is let go, all of them are answered", async (t) => {
    const { after, steps } = await ask(t, [...HELD, wants("A", "y", "x"), wants("B", "y", "x", "slowly"), wants("C", "x", "x"), letsGo("R"), letsGo("G")]);
    assert.ok(steps.every(({ applied }) => applied));
    assert.deepEqual([after.waiting, stateOf(after, config).tables["taken"]], [[], [{ name: "A" }, { name: "B" }, { name: "C" }]]);
  });
});
