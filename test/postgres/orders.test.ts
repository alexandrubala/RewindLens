// The adapter contract on real PostgreSQL, with the shop of the incident `orders`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnose } from "../../src/causal/diagnosis.ts";
import { recount } from "../../src/causal/recount.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { keepsTheContract } from "../support/adapter-contract.ts";
import { containerLab, withoutPostgres } from "../support/containers.ts";

const incident = incidentOf("orders");

keepsTheContract({
  name: "HTTP on PostgreSQL, a stale read", incident, trace: readTrace(tracePath("orders")), witness: ["p06", "p08", "p11"],
  impossible: { id: "x", action: "order.continues", deps: [], args: { order: "O-999" } }, verdicts: ["fixes", "does-not-fix", "does-not-fix", "regression"],
  lab: () => containerLab(incident.adapter!), skip: withoutPostgres,
});

test("strict: each rehearsal with a repair, without one and on a fresh start shows the same twice, on two databases", { skip: withoutPostgres, timeout: 330_000 }, async () => {
  // Four events, so that hardly anything has to be searched. What a repair makes of the whole recording is asked in the contract above.
  const whole = readTrace(tracePath("orders"));
  const trace = { ...whole, events: whole.events.filter(({ id }) => ["p02", "p06", "p08", "p11"].includes(id)) };
  const { body, evidence } = await diagnose({ lab: containerLab(incident.adapter!), incident, trace, emit: () => {}, concurrency: 4, maxRuns: 200, maxMs: 300_000, execTimeoutMs: 60_000, exact: true });
  assert.deepEqual([body.problems, body.outcome, body.claim, body.search!.witness, body.unrepaired!.sound], [[], "diagnosed", "global-minimum", ["p06", "p08", "p11"], true]);
  const { unfounded, rehearsals, answers } = recount({ body, evidence });
  assert.deepEqual([unfounded, rehearsals, answers.branches], [[], { asked: 22, shown: 22, replays: 44 }, answers.replays]);
  assert.ok(body.interventions.every(({ witness, recorded, ordinary, cleanRoom }) => [witness, recorded, ordinary, cleanRoom].every(({ runs, error }) => runs === 2 && error === null)));
});
