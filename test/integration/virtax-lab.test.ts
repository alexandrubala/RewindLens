// Whole diagnoses over the Virtax SDK, on SIMULATED machines behind the vendor's fake control plane. Nothing is live.
import assert from "node:assert/strict";
import { test } from "node:test";
import { approval } from "../../src/live/approved.ts";
import { diagnose, type DiagnosisOptions } from "../../src/causal/diagnosis.ts";
import type { Resource } from "../../src/providers/virtax/virtax-run.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { journalOf } from "../support/index.ts";
import { IMAGE, labOn, simulatedApplications, type Faults, type SimulatedApplications } from "../support/simulated-applications.ts";
import { inventory } from "../support/simulated-cluster.ts";
import { VirtaxLab } from "../../src/providers/virtax/virtax-lab.ts";

const run = (cluster: SimulatedApplications, options: Partial<DiagnosisOptions> = {}) =>
  diagnose({
    lab: labOn(cluster),
    incident: incidentOf("checkout"),
    trace: readTrace(tracePath("checkout")),
    emit: () => {},
    concurrency: 3,
    maxRuns: 400,
    maxMs: 60_000,
    execTimeoutMs: 20_000,
    exact: false,
    ...options,
  });

test("a diagnosis over the SDK's protocol: forks go on as the captured process, and it is still not live", async (t) => {
  const cluster = await simulatedApplications(t);
  const { body, evidence } = await run(cluster);
  assert.deepEqual(body.problems, []);
  assert.deepEqual([body.outcome, body.claim, body.search!.witness], ["diagnosed", "1-minimal", ["e03", "e06", "e09"]]);
  assert.deepEqual(body.interventions.map(({ verdict }) => verdict), ["fixes", "does-not-fix", "does-not-fix", "regression"]);
  assert.deepEqual([body.provider.live, body.provider.capturesMemory], [false, false]);
  assert.match(body.provider.label, /^NOT LIVE/);

  const forked = evidence.counterfactuals.filter(({ startedAsCaptured }) => startedAsCaptured);
  assert.ok(forked.length > 20 && forked.every(({ instance }) => instance === evidence.sourceInstance));
  // A fresh start is another process, and shows it.
  const fresh = evidence.counterfactuals.filter(({ purpose }) => purpose === "reset");
  assert.ok(fresh.length === 3 && fresh.every(({ instance }) => instance !== evidence.sourceInstance));
  assert.equal(new Set(evidence.counterfactuals.map(({ branch }) => branch.id)).size, evidence.counterfactuals.length);
  assert.ok(evidence.counterfactuals.every(({ branch }) => branch.id!.startsWith("mch_") && branch.disk!.startsWith("dsk_")));
});

test("each branch is gone, disk and network included, before the next takes its place, and at the end so is everything", async (t) => {
  const cluster = await simulatedApplications(t);
  const { evidence } = await run(cluster, { concurrency: 2 });
  // The source, the branch that is left alone, and two at work.
  assert.ok(cluster.most() <= 4, `${cluster.most()} machines at once`);
  assert.ok(evidence.counterfactuals.every(({ cleanup, branch }) => cleanup.left.length === 0 && cleanup.removed.length === 3 && cleanup.removed.includes(branch.id!) && cleanup.removed.includes(branch.disk!)));
  assert.deepEqual(evidence.cleanup.left, []);
  assert.deepEqual(await inventory(cluster.client), []);
});

test("every machine has the run's label and no way out", async (t) => {
  const cluster = await simulatedApplications(t);
  await run(cluster);
  assert.ok(cluster.created.length > 20);
  const nets = cluster.created.flatMap(({ devices }) => devices.filter((device) => device.kind === "net"));
  assert.equal(new Set(nets.map(({ network }) => network)).size, cluster.created.length, "two machines were on one network");
  for (const { labels, devices } of cluster.created) {
    assert.equal(labels?.["forklab-run"], "diagnosis-1");
    assert.deepEqual(devices.filter((device) => device.kind === "net").map(({ name, egress }) => ({ name, egress })), [{ name: "eth0", egress: false }]);
  }
});

for (const { fault, faults, problem } of [
  { fault: "forks that boot again", faults: { coldForks: true }, problem: /did not start from the captured state/ },
  { fault: "forks with the right state in another process", faults: { otherProcess: true }, problem: /not the captured process going on, but another one/ },
  { fault: "forks that share the source's memory", faults: { sharedMemory: true }, problem: /did not start from the captured state|the source changed/ },
  { fault: "output that is no answer", faults: { answer: () => "hello\n" }, problem: /expected one answer/ },
] satisfies { fault: string; faults: Faults; problem: RegExp }[]) {
  test(`not taken for a finding: ${fault}`, async (t) => {
    const cluster = await simulatedApplications(t, faults);
    const { body } = await run(cluster);
    assert.equal(body.outcome, "inconclusive");
    assert.ok(body.claim === "none", body.claim);
    assert.match(body.problems.join("\n"), problem);
    assert.deepEqual(await inventory(cluster.client), []);
  });
}

test("a branch whose machine never starts is removed too, and its replay says why there was none", async (t) => {
  const cluster = await simulatedApplications(t, { neverRuns: /^forklab-confirm-/ });
  const { body, evidence } = await run(cluster, { lab: labOn(cluster, { waitMs: 300 }) });
  assert.equal(body.outcome, "inconclusive");
  const failed = evidence.counterfactuals.filter(({ purpose }) => purpose === "confirm");
  assert.equal(failed.length, 2);
  assert.ok(failed.every(({ verdict, reason, cleanup }) => verdict === "inconclusive" && /the cluster says: no worker has room/.test(reason!) && cleanup.removed.length === 3 && cleanup.left.length === 0));
  assert.deepEqual(await inventory(cluster.client), []);
});

test("a disk that cannot be removed stops the search and is in the receipt", async (t) => {
  const cluster = await simulatedApplications(t, { keepsDisk: /^forklab-reduce-/ });
  const { body, evidence } = await run(cluster, { concurrency: 1 });
  assert.equal(body.outcome, "inconclusive");
  assert.match(body.problems.join(), /reduce-\d+ could not be removed, so no more branches were made: the disk is held/);
  assert.equal(evidence.counterfactuals.filter(({ purpose }) => purpose === "reduce").length, 1);
  assert.deepEqual(evidence.cleanup.left.map(({ id }) => id), await inventory(cluster.client));
  assert.equal(evidence.cleanup.left.length, 1);
});

test("removing one branch spares its namesakes in other runs, its siblings and the point", async (t) => {
  const cluster = await simulatedApplications(t);
  const app = incidentOf("checkout").app;
  const theirs = labOn(cluster, { runId: "someone-else" });
  await theirs.start("one", app);
  const made: Resource[] = [];
  const ours = labOn(cluster, { observe: { created: (resource) => made.push(resource) } });
  const source = await ours.start("source", app);
  const point = await ours.capture(source, "p");
  const [one] = [await ours.fork(point, "one"), await ours.fork(point, "one-more")];
  const before = await inventory(cluster.client);
  const receipt = await ours.release("one");
  const network = made.find(({ name }) => name === "forklab-one-net")!;
  assert.deepEqual([...receipt.removed].sort(), [one.id, one.disk!, network.id].sort());
  assert.deepEqual(receipt.left, []);
  assert.deepEqual(await inventory(cluster.client), before.filter((id) => !receipt.removed.includes(id)));
  assert.deepEqual(await ours.release("one"), { removed: [], left: [] });
  await assert.rejects(ours.send(one, { nonce: "n", seed: 0, events: [], patch: null, onInapplicable: "stop" }, 1000), /no such branch/);
  assert.ok(made.some(({ id }) => id === one.disk));
});

test("a configured client is no proof of memory for a diagnosis either", async (t) => {
  const { client } = await simulatedApplications(t);
  const journal = await journalOf(t, "r");
  const info = (cluster: "real" | "vendor-fake", memoryProven?: boolean) => {
    const { live, capturesMemory } = new VirtaxLab({ client, image: IMAGE, runId: "r", cluster, approval, journal, ...(memoryProven === undefined ? {} : { memoryProven, provenDigest: null }) }).info;
    return { live, capturesMemory };
  };
  assert.deepEqual(info("real"), { live: true, capturesMemory: false });
  assert.deepEqual(info("real", true), { live: true, capturesMemory: true });
  assert.deepEqual(info("vendor-fake", true), { live: false, capturesMemory: false });
});
