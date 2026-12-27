// HTTP on PostgreSQL through `VirtaxLab` and the real SDK, against the vendor's fake control plane, with real containers in
// place of the machines. It shows that a machine's command, its jobs and its removal fit the guest image, and that a fork
// which is not the captured database going on is found out. SIMULATED: it shows nothing about capture on Virtax.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { diagnose } from "../../src/causal/diagnosis.ts";
import type { Job } from "../../src/causal/lab.ts";
import { VirtaxLab } from "../../src/providers/virtax/virtax-lab.ts";
import { containerLab, withoutPostgres } from "../support/containers.ts";
import { inventory } from "../support/simulated-cluster.ts";
import { simulatedMachines, type Insides } from "../support/simulated-machines.ts";
import { vouchersIncident as incident, vouchersTrace as trace } from "../support/vouchers/vouchers.ts";

const adapter = incident.adapter!;
/** For a whole search in containers. A hosted runner came within 20 seconds of the two minutes that it had. */
const WHOLE_MS = 600_000;
const insides = (pretends: Insides["pretends"]): Insides => ({
  lab: containerLab(adapter),
  appOf: (command) => JSON.parse(command.at(-1)!).files["rules.cjs"],
  jobOf: (input) => (JSON.parse(input) as { job: Job }).job,
  pretends,
});

// One after the other: the vendor's fake stands in for the one cluster this process can reach.
describe("HTTP on PostgreSQL over the SDK, SIMULATED", { concurrency: 1, skip: withoutPostgres }, () => {
  test("a whole diagnosis, and it does not pass for a live one", { timeout: WHOLE_MS + 60_000 }, async (t) => {
    const { client } = await simulatedMachines(t, insides("to be the process, with its connections and transactions"));
    const lab = new VirtaxLab({ client, cluster: "vendor-fake", image: "registry.example/guest", adapter, runId: "sdk-1", waitMs: 60_000, retryMs: 5000 });
    const { body, evidence } = await diagnose({ lab, incident, trace, emit: () => {}, concurrency: 4, maxRuns: 200, maxMs: WHOLE_MS, execTimeoutMs: 60_000, exact: false });
    assert.deepEqual(body.problems, []);
    assert.deepEqual([body.outcome, body.search!.witness, body.interventions.map(({ verdict }) => verdict)], ["diagnosed", ["r2", "r5", "r7"], ["fixes", "does-not-fix"]]);
    assert.deepEqual([body.provider.live, body.provider.capturesMemory], [false, false]);
    assert.match(body.provider.label, /^NOT LIVE/);
    assert.ok(body.captured!.continuity!.includes("till-a.transaction-began") && body.captured!.continuity!.includes("postgres.started"));
    assert.deepEqual([evidence.cleanup.left, await inventory(client)], [[], []]);
  });

  test("a fork with the right process and data and another PostgreSQL behind it is no finding", async (t) => {
    const { client } = await simulatedMachines(t, insides("to be the process"));
    const lab = new VirtaxLab({ client, cluster: "vendor-fake", image: "registry.example/guest", adapter, runId: "sdk-2", waitMs: 60_000, retryMs: 5000 });
    const { body } = await diagnose({ lab, incident, trace, emit: () => {}, concurrency: 2, maxRuns: 200, maxMs: 120_000, execTimeoutMs: 60_000, exact: false });
    assert.deepEqual([body.outcome, body.claim], ["inconclusive", "none"]);
    // A new database cluster, other connections, and another transaction, whatever numbers they happen to have.
    assert.match(body.problems.join("\n"), /does not carry on what was captured: another .*postgres\.started, postgres\.system.*till-a\.connected.*till-a\.transaction-began/);
    assert.deepEqual(await inventory(client), []);
  });
});
