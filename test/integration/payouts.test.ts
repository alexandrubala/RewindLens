// The incident whose warm-up has a length to choose, on MOCK: real processes, no machine, no memory capture.
import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnose } from "../../src/causal/diagnosis.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { payoutsIncident } from "../../src/incidents/payouts.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";
import { createService } from "../support/simulated-applications.ts";

const job = (events: any, changes = {}) => ({ nonce: "n", seed: 5, events, patch: null, onInapplicable: "stop" as const, ...changes });

test("the engine finds two payouts that overdraw an account, and only one of three repairs holds", async () => {
  const lab = new MockLab();
  const { body, evidence } = await diagnose({
    lab, incident: payoutsIncident.workload!.at(300), trace: readTrace(tracePath("payouts")), emit: () => {},
    concurrency: 4, maxRuns: 400, maxMs: 600_000, execTimeoutMs: 20_000, exact: false,
  });
  assert.deepEqual([body.outcome, body.claim, body.search!.witness], ["diagnosed", "1-minimal", ["p05", "p07", "p09"]]);
  assert.deepEqual([body.reset!.strict.verdict, body.reset!.lenient.verdict, body.reset!.recorded.verdict], ["invalid", "clean", "clean"]);
  assert.deepEqual(Object.fromEntries(body.interventions.map(({ id, verdict, cleanRoom }) => [id, [verdict, cleanRoom.pass]])), {
    "count-pending-payouts": ["fixes", true],
    // Holds what is requested from now on. The payout that is under way was never held.
    "hold-on-request": ["does-not-fix", true],
    "one-payout-at-a-time": ["regression", true],
  });
  assert.deepEqual(evidence.cleanup.left, []);
});

test("the warm-up reads the whole journal: the oracle works out its hash chain again, and one entry less shows", async () => {
  const at = payoutsIncident.workload!.at;
  const warmed = async (entries: number) => (await (await createService(payoutsIncident.app)).run(job(at(entries).warmUp))).after;
  for (const entries of [0, 1, 1000]) assert.deepEqual(at(entries).warm(await warmed(entries)).filter(({ pass }) => !pass), []);
  const short = at(1000).warm(await warmed(999)).filter(({ pass }) => !pass).map(({ id }) => id);
  assert.deepEqual(short, ["journal-read", "balances"]);
  // A state that only claims to have read them all does not have the chain's end.
  const seen = (await warmed(999)) as { state: any; waiting: any };
  seen.state.journal.entries = 1000;
  assert.ok(at(1000).warm(seen).some(({ id, pass }) => id === "journal-read" && !pass));
});

test("its application has no clock, no timer and no chance in it", () => {
  assert.doesNotMatch(payoutsIncident.app, /setTimeout|setInterval|setImmediate|Date\b|Math\.random|performance|node:fs|Atomics/);
});
