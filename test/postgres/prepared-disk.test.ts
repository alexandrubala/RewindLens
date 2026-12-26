// A benchmark on a prepared disk, of an application that is HTTP on PostgreSQL. The vendor's fake answers the SDK, and the
// insides of its machines are containers of the real guest image. SIMULATED: no disk is copied and no memory is captured.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { preparedBenchmark } from "../../src/benchmark/prepared.ts";
import type { Job } from "../../src/causal/lab.ts";
import { PristineDisk } from "../../src/providers/virtax/pristine-disk.ts";
import { containerLab, withoutPostgres } from "../support/containers.ts";
import { inventory } from "../support/simulated-cluster.ts";
import { simulatedMachines } from "../support/simulated-machines.ts";
import { vouchersIncident as incident, vouchersTrace as trace } from "../support/vouchers/vouchers.ts";

const adapter = incident.adapter!;

describe("a prepared disk with PostgreSQL on it, SIMULATED", { skip: withoutPostgres }, () => {
  test("another adapter's machines boot from copies with the command they need, and answer the same in both arms", async (t) => {
    const { client } = await simulatedMachines(t, {
      lab: containerLab(adapter),
      appOf: (command) => JSON.parse(command.at(-1)!).files["rules.cjs"],
      jobOf: (input) => (JSON.parse(input) as { job: Job }).job,
      pretends: "to be the process, with its connections and transactions",
    });
    const source = new PristineDisk({ lab: { client, cluster: "vendor-fake", image: "registry.example/guest", adapter, runId: "prepared-1", waitMs: 60_000, retryMs: 5000 }, provenDigest: null });
    const { body, evidence } = await preparedBenchmark({ source, incident, trace, workloads: [null], pairs: 1, parallel: 4, maxMs: 600_000, execTimeoutMs: 60_000, emit: () => {} });
    assert.deepEqual([body.outcome, body.equivalent, body.problems, body.provider.live], ["measured", true, [], false]);
    assert.deepEqual(evidence.resources.map(({ arm, machinesBooted, copiesOfPreparedDisk, disksFromImage }) => [arm, machinesBooted, copiesOfPreparedDisk, disksFromImage]), [
      ["fork", 1, 1, 0], ["restart", body.plans[0]!.selections.length, body.plans[0]!.selections.length, 0],
    ]);
    assert.deepEqual([evidence.cleanup.left, evidence.removal.left, await inventory(client)], [[], [], []]);
  });
});
