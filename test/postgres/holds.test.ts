// The adapter contract on real PostgreSQL, with the shop of the incident `holds`: a race between transactions that are all right by
// themselves. And what an ordinary test of two customers at the same moment would have shown.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { diagnose } from "../../src/causal/diagnosis.ts";
import { replay } from "../../src/causal/lab.ts";
import { recount } from "../../src/causal/recount.ts";
import { sealDiagnosis } from "../../src/causal/report.ts";
import type { TraceEvent } from "../../src/causal/trace.ts";
import { release } from "../../src/evidence/publication.ts";
import { httpPostgres, stateOf } from "../../src/adapters/http-postgres/adapter.ts";
import { happens, readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { keepsTheContract } from "../support/adapter-contract.ts";
import { containerLab, withoutPostgres } from "../support/containers.ts";
import { byHand } from "../support/holds-by-hand.ts";
import { ROOT } from "../support/index.ts";

const incident = incidentOf("holds");
const trace = readTrace(tracePath("holds"));
const holds = httpPostgres(join(ROOT, "fixtures/incidents/holds")).config;

keepsTheContract({
  name: "HTTP on PostgreSQL, a unit that nobody counts between two commits", incident, trace, witness: ["h05", "h07", "h11"],
  impossible: { id: "x", action: "card.approved", deps: [], args: { order: "H-999" } }, verdicts: ["fixes", "fixes", "does-not-fix", "does-not-fix", "regression"],
  lab: () => containerLab(incident.adapter!), skip: withoutPostgres,
});

const TIMEOUT_MS = 60_000;
const job = (events: readonly TraceEvent[]) => ({ seed: trace.seed, events, patch: null, onInapplicable: "skip" as const });

test("strict and exact: 49 shorter traces ruled out by two replays each, and every replay shows what was worked out by hand", { skip: withoutPostgres, timeout: 660_000 }, async () => {
  const { body, evidence } = await diagnose({ lab: containerLab(incident.adapter!), incident, trace, emit: () => {}, concurrency: 4, maxRuns: 800, maxMs: 600_000, execTimeoutMs: TIMEOUT_MS, exact: true });
  assert.deepEqual([body.problems, body.outcome, body.claim, body.settings.confidence, body.search!.witness], [[], "diagnosed", "global-minimum", "strict", ["h05", "h07", "h11"]]);
  assert.deepEqual(body.search!.exact!.lengths, [{ events: 0, admissible: 1, ruledOut: 1 }, { events: 1, admissible: 9, ruledOut: 9 }, { events: 2, admissible: 39, ruledOut: 39 }]);
  const counted = recount({ body, evidence });
  assert.deepEqual([counted.unfounded, counted.shorter], [[], { possible: 49, ruledOut: 49, replays: 98 }]);
  assert.equal(counted.answers.branches, counted.answers.replays);
  // Five repairs with four tests, three of those without a repair, and three fresh starts: each twice, on a database of its own every time.
  assert.deepEqual([counted.rehearsals, evidence.rehearsals], [{ asked: 26, shown: 26, replays: 52 }, 52]);
  const byId = new Map(trace.events.map((event) => [event.id, event]));
  for (const { purpose, kept, verdict } of evidence.counterfactuals.filter((each) => ["baseline", "confirm", "reduce", "recheck", "exact"].includes(each.purpose))) {
    assert.equal(verdict, byHand(kept.map((id) => byId.get(id)!)), `${purpose} of ${kept.join(" ") || "nothing"}`);
  }
  assert.deepEqual(body.interventions.map(({ id, witness, recorded, ordinary, cleanRoom }) => [id, ...[witness, recorded, ordinary, cleanRoom].map(({ pass }) => pass)]), [
    ["settle-with-the-payment", true, true, true, true],
    ["count-paid-holds", true, true, true, true],
    // A gate stays shut for longer than anybody waits, so what only makes the gap less likely does not pass for a repair.
    ["wait-a-little", false, false, true, false],
    // Right for every order that begins after it, and wrong for the one that is under way. A test on a new shop cannot show that.
    ["take-at-checkout", false, false, true, true],
    // A unit that somebody cancelled is never sold again.
    ["count-every-hold", true, true, false, true],
  ]);
  assert.deepEqual([body.isolation, body.cleanedUp], [{ sourceUnchanged: true, bystanderUnchanged: true }, true]);
  // Every word of the report is one that somebody has read, so it may be published as it is.
  const run = { id: "20260101T000000Z-00000001", startedAt: "2026-01-01T00:00:00.000Z", durationMs: 1, maxParallel: 4, node: "v22", platform: "test" };
  const { released, unreviewed } = release(JSON.parse(JSON.stringify(sealDiagnosis(run, body, evidence))));
  assert.deepEqual([unreviewed, released], [[], true]);
});

test("two customers at the very same moment are kept apart, so a test that plays only that finds nothing", { skip: withoutPostgres, timeout: 120_000 }, async (t) => {
  const lab = containerLab(incident.adapter!);
  t.after(async () => assert.deepEqual((await lab.cleanup()).left, []));
  const play = async (name: string, events: readonly TraceEvent[]) => stateOf((await replay(lab, await lab.start(name, incident.app), job(events), TIMEOUT_MS)).after, holds);
  const [together, inTheGap] = await Promise.all([
    play("together", happens([...["H-240", "H-241"].map((order) => ["checkout.submitted", { order, sku: "LAMP", quantity: 1 }] as const), ["card.approved", { order: "H-240" }], ["order.settles", { order: "H-240" }]])),
    play("in-the-gap", happens([["checkout.submitted", { order: "H-240", sku: "LAMP", quantity: 1 }], ["card.approved", { order: "H-240" }], ["checkout.submitted", { order: "H-241", sku: "LAMP", quantity: 1 }], ["order.settles", { order: "H-240" }], ["card.approved", { order: "H-241" }], ["order.settles", { order: "H-241" }]])),
  ]);
  const lamps = ({ tables }: typeof together) => tables["stock"]!.find(({ sku }) => sku === "LAMP")!["on_hand"];
  assert.deepEqual([together!.tables["orders"], lamps(together!), together!.invariants], [[{ id: "H-240", status: "paid" }], 0, []]);
  // Two paid orders and a stock of -1, which is what the report on WooCommerce describes.
  assert.deepEqual([inTheGap!.tables["orders"], lamps(inTheGap!)], [[{ id: "H-240", status: "paid" }, { id: "H-241", status: "paid" }], -1]);
  assert.deepEqual(inTheGap!.invariants, [{ invariant: "no-oversell", subject: "LAMP", found: 2 }]);
});
