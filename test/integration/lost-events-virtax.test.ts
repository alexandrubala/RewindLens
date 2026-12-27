// What happens on a cluster when what happens there cannot be written down any more, as on a full disk. SIMULATED: the
// vendor's fake control plane, of which there can be one at a time in a process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { preparedBenchmark } from "../../src/benchmark/prepared.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { identify } from "../../src/live/connection.ts";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { runSmoke } from "../../src/live/smoke.ts";
import { PristineDisk } from "../../src/providers/virtax/pristine-disk.ts";
import { VirtaxLab } from "../../src/providers/virtax/virtax-lab.ts";
import { FULL, fullAt } from "../support/full-disk.ts";
import { simulatedApplications } from "../support/simulated-applications.ts";
import { inventory, simulatedCluster } from "../support/simulated-cluster.ts";

const TRACE = readTrace(tracePath("payouts"));

for (const [type, nth] of [["benchmark.started", 1], ["preparation.finished", 1], ["sample.finished", 1], ["prepared-disk.removed", 1], ["benchmark.finished", 1]] as const) {
  test(`ends a benchmark on a prepared disk, which is removed all the same: ${type} ${nth}`, async (t) => {
    const cluster = await simulatedApplications(t);
    const log = fullAt(type, nth);
    let machines = 0;
    const source = new PristineDisk({ lab: { client: cluster.client, cluster: "vendor-fake", image: DEFAULT_IMAGE, runId: "full-1", waitMs: 10_000, retryMs: 2000, observe: { created: ({ type: made }) => void (log.full() && made === "machine" && machines++) } } });
    const { body, evidence } = await preparedBenchmark({ incident: incidentOf("payouts"), trace: TRACE, workloads: [50], pairs: 1, parallel: 2, maxMs: 600_000, execTimeoutMs: 20_000, source, emit: log.emit });
    assert.deepEqual([body.outcome, body.cleanedUp, evidence.removal.left], ["inconclusive", true, []]);
    assert.match(body.problems.join("\n"), FULL);
    assert.equal(machines, 0);
    assert.deepEqual(await inventory(cluster.client), []);
  });
}

test("removes the prepared disk also when the measuring ends in a way that nobody expected", async (t) => {
  const cluster = await simulatedApplications(t);
  const source = new PristineDisk({ lab: { client: cluster.client, cluster: "vendor-fake", image: DEFAULT_IMAGE, runId: "full-2", waitMs: 10_000, retryMs: 2000 } });
  const broken = { ...incidentOf("payouts"), workload: { unit: "passes", at: () => { throw new Error("no such length"); } } };
  await assert.rejects(preparedBenchmark({ incident: broken as never, trace: TRACE, workloads: [50], pairs: 1, parallel: 1, maxMs: 60_000, execTimeoutMs: 20_000, source, emit: () => {} }), /no such length/);
  assert.deepEqual(await inventory(cluster.client), []);
});

for (const type of ["image.resolved", "resource.created", "operation.timed", "check.finished", "cleanup.finished"] as const) {
  test(`ends a smoke test, which then vouches for nothing: ${type}`, async (t) => {
    const { client } = await simulatedCluster(t);
    const log = fullAt(type, 2 - Number(type === "image.resolved" || type === "cleanup.finished"));
    const body = await runSmoke({ connection: await identify(client, "0".repeat(64)), image: DEFAULT_IMAGE, runId: "full-3", emit: log.emit, waitMs: 10_000, retryMs: 5000, execTimeoutMs: 10_000 });
    assert.equal(body.outcome, "failed");
    assert.match(body.error ?? "", /written down/);
    assert.deepEqual(body.cleanup.left, []);
    assert.deepEqual(await inventory(client), []);
  });
}

test("ends a run of a lab whose observer fails, and not the removal of what it made", async (t) => {
  const { client } = await simulatedApplications(t);
  let calls = 0;
  const lab = new VirtaxLab({ client, cluster: "vendor-fake", image: DEFAULT_IMAGE, runId: "full-4", waitMs: 10_000, retryMs: 2000, observe: { created: () => { calls++; throw new Error("ENOSPC"); }, timed: () => { throw new Error("ENOSPC"); } } });
  await assert.rejects(lab.start("source", incidentOf("payouts").app), /cannot be written down any more, so nothing more is made: ENOSPC/);
  assert.ok(calls <= 2, String(calls));
  const receipt = await lab.cleanup();
  assert.deepEqual(receipt.left, []);
  assert.ok(receipt.removed.length > 0);
  assert.deepEqual(await inventory(client), []);
});
