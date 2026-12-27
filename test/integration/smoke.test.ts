// The live smoke test, on SIMULATED machines behind the vendor's fake control plane. Nothing here is live.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VirtaxError } from "virtax";
import { acceptProof } from "../../src/live/proof.ts";
import { formatSmoke, sealSmoke, type SmokeBody } from "../../src/live/smoke.ts";
import { altered } from "../support/simulated-applications.ts";
import { inventory, simulatedCluster, smokeOn, type Faults } from "../support/simulated-cluster.ts";

const failedChecks = (body: SmokeBody) => body.checks.filter(({ pass }) => !pass).map(({ id }) => id);

test("a cluster that does everything right passes every proof, and is still not called live", async (t) => {
  const cluster = await simulatedCluster(t);
  const { body, events } = await smokeOn(cluster);
  assert.equal(body.error, null);
  assert.deepEqual(failedChecks(body), []);
  assert.deepEqual(body.proofs, { memory: "passed", disk: "passed", isolation: "passed", egress: "passed", network: "passed" });
  assert.equal(body.schema, "forklab.smoke/2");
  assert.equal(body.outcome, "passed");
  assert.deepEqual(body.cluster, { build: "fake", live: false });
  assert.match(formatSmoke(sealSmoke(body)), /NOT LIVE/);
  assert.ok(events.every(({ live }) => !live));
});

test("evidence holds the ids, the label and a timing of every step, and nothing is left", async (t) => {
  const cluster = await simulatedCluster(t);
  const { body, events } = await smokeOn(cluster, { runId: "smoke-7" });
  const count = (type: string) => body.resources.filter((resource) => resource.type === type).length;
  assert.deepEqual([count("network"), count("disk"), count("machine"), count("point")], [4, 5, 5, 1]);
  assert.equal(body.run.label, "forklab-run=smoke-7");
  assert.deepEqual([...new Set(events.flatMap((event) => (event.type === "resource.created" ? [event.data.label] : [])))], ["forklab-run=smoke-7", "forklab-run=smoke-7-stranger"]);
  assert.deepEqual(body.resources.map(({ id }) => id).sort(), [...body.cleanup.removed].sort());
  assert.deepEqual(body.cleanup.left, []);
  assert.deepEqual(await inventory(cluster.client), []);

  const operations = body.timings.map(({ operation }) => operation);
  for (const expected of ["source.start", "incident.capture", "incident.ready", "fork-a.disk-copy", "fork-a.start", "fork-a.fork-to-answer", "fork-b.fork-to-answer", "cleanup"]) {
    assert.ok(operations.includes(expected), expected);
  }
  // The blocked connection takes seconds to give up on a real network. It is asked after the fork has been timed.
  assert.ok(operations.indexOf("fork-a.fork-to-answer") < operations.indexOf("fork-a.probe.egress"));
  const resolved = events.find((event) => event.type === "image.resolved");
  assert.ok(resolved !== undefined && resolved.type === "image.resolved" && resolved.data.digest === body.imageDigest);
  assert.ok(body.timings.every(({ ms }) => Number.isFinite(ms) && ms >= 0));
  // Each id is written down before the wait for it, so that a run that is killed can still be cleaned up by hand.
  const at = (type: string, matches: (data: any) => boolean) => events.findIndex((event) => event.type === type && matches(event.data));
  assert.ok(at("resource.created", (data) => data.type === "point") < at("operation.timed", (data) => data.operation === "incident.ready"));
});

test("every machine is made with egress off, each but the neighbour on a network of its own, and asked as root", async (t) => {
  const cluster = await simulatedCluster(t);
  const { body } = await smokeOn(cluster);
  const egress = body.checks.filter(({ id }) => id.endsWith("egress-off"));
  assert.equal(egress.length, 5);
  assert.deepEqual(body.checks.find(({ id }) => id === "networks-are-their-own")!.actual, [["fork-a"], ["fork-b"], ["neighbour", "source"], ["stranger"]].map((members) => ({ extern: false, members })));
  assert.ok(egress.every(({ actual }) => JSON.stringify(actual) === '[{"egress":false,"name":"eth0"}]' || JSON.stringify(actual) === '[{"name":"eth0","egress":false}]'));
  assert.ok(cluster.ran.length >= 7 && cluster.ran.every(({ user }) => user === "root"));
});

for (const { fault, faults, proofs, checks } of [
  {
    fault: "forks that boot again and lose the counter",
    faults: { coldForks: true },
    proofs: { memory: "failed", disk: "passed", isolation: "failed", egress: "passed", network: "passed" },
    checks: ["fork-a-inherits-memory", "fork-b-inherits-memory", "fork-a-changes", "fork-b-unchanged"],
  },
  {
    fault: "a counter restored to 7 in another process",
    faults: { restoredCounter: true },
    proofs: { memory: "failed", disk: "passed", isolation: "failed", egress: "passed", network: "passed" },
    checks: ["fork-a-inherits-memory", "fork-b-inherits-memory", "fork-a-changes", "fork-b-unchanged"],
  },
  {
    fault: "forks without the source's disk",
    faults: { emptyForkDisks: true },
    proofs: { memory: "passed", disk: "failed", isolation: "failed", egress: "passed", network: "passed" },
    checks: ["fork-a-inherits-disk", "fork-b-inherits-disk", "fork-b-unchanged"],
  },
  {
    fault: "forks that share the source's memory",
    faults: { sharedMemory: true },
    proofs: { memory: "passed", disk: "passed", isolation: "failed", egress: "passed", network: "passed" },
    checks: ["source-unchanged", "fork-b-unchanged"],
  },
  {
    fault: "forks that share the source's disk",
    faults: { sharedDisks: true },
    proofs: { memory: "passed", disk: "passed", isolation: "failed", egress: "passed", network: "passed" },
    checks: ["source-unchanged", "fork-b-unchanged"],
  },
  {
    fault: "a fork that reaches the outside",
    faults: { leaks: "ipv4" },
    proofs: { memory: "passed", disk: "passed", isolation: "passed", egress: "failed", network: "passed" },
    checks: ["fork-a-cannot-connect-out", "fork-b-cannot-connect-out"],
  },
  {
    fault: "a fork that reaches the outside over IPv6",
    faults: { leaks: "ipv6" },
    proofs: { memory: "passed", disk: "passed", isolation: "passed", egress: "failed", network: "passed" },
    checks: ["fork-a-cannot-connect-out-ipv6", "fork-b-cannot-connect-out-ipv6"],
  },
  {
    fault: "a fork whose questions for names go out",
    faults: { leaks: "name" },
    proofs: { memory: "passed", disk: "passed", isolation: "passed", egress: "failed", network: "passed" },
    checks: ["fork-a-cannot-ask-for-names", "fork-b-cannot-ask-for-names"],
  },
  {
    fault: "networks that do not keep machines apart",
    faults: { reach: "everybody" },
    proofs: { memory: "passed", disk: "passed", isolation: "passed", egress: "passed", network: "failed" },
    checks: ["neighbour-reaches-source-alone", "source-reaches-its-neighbour-alone", "fork-a-reaches-nobody", "fork-b-reaches-nobody", "stranger-reaches-nobody"],
  },
  {
    // Where nobody gets anywhere, that the forks do not either shows nothing.
    fault: "machines that cannot be reached at all",
    faults: { reach: "nobody" },
    proofs: { memory: "passed", disk: "passed", isolation: "passed", egress: "passed", network: "failed" },
    checks: ["neighbour-reaches-source-alone", "source-reaches-its-neighbour-alone", "neighbour-still-reaches-source"],
  },
] satisfies { fault: string; faults: Faults; proofs: object; checks: string[] }[]) {
  test(`found out: ${fault}`, async (t) => {
    const cluster = await simulatedCluster(t, faults);
    const { body } = await smokeOn(cluster);
    assert.deepEqual(body.proofs, proofs);
    assert.deepEqual(failedChecks(body), checks);
    assert.equal(body.outcome, "failed");
    assert.deepEqual(await inventory(cluster.client), []);
  });
}

test("a fork that the cluster puts on the source's network is not used, and removed", async (t) => {
  const cluster = await simulatedCluster(t, { allBeside: "forklab-source" });
  const { body } = await smokeOn(cluster);
  assert.match(body.error!, /machine fork-a \(mch_\w+\) is not cut off as it should be: it is on the network net_\w+ and not on net_\w+, which was made for it/);
  assert.equal(body.outcome, "failed");
  assert.deepEqual(cluster.ran.length, 2);
  assert.deepEqual(await inventory(cluster.client), []);
});

test("a source its worker cannot start fails with the cluster's reason, proves nothing, and is removed", async (t) => {
  // The words are made up after the shape the Virtax docs give. No cluster said them here.
  const why = "its worker could not start it, 3 times since 21:02 UTC: cannot map guest memory";
  const cluster = await simulatedCluster(t, { neverRuns: { name: "forklab-source", why } });
  const { body, events } = await smokeOn(cluster, { waitMs: 400 });
  assert.match(body.error!, /did not run within 400 ms; the cluster says: its worker could not start it/);
  assert.deepEqual(body.proofs, { memory: "not-reached", disk: "not-reached", isolation: "not-reached", egress: "not-reached", network: "not-reached" });
  assert.deepEqual(body.checks, []);
  assert.equal(body.outcome, "failed");
  assert.ok(events.some((event) => event.type === "machine.waiting" && event.data.why === why));
  assert.equal(body.resources.filter(({ type }) => type === "machine").length, 1);
  assert.deepEqual(body.cleanup.left, []);
  assert.deepEqual(await inventory(cluster.client), []);
});

test("a fork that never runs leaves the proof unfinished, not passed", async (t) => {
  const cluster = await simulatedCluster(t, { neverRuns: { name: "forklab-fork-b", why: "no room" } });
  const { body } = await smokeOn(cluster, { waitMs: 400 });
  assert.match(body.error!, /fork-b .* the cluster says: no room/);
  assert.equal(body.proofs.memory, "not-reached");
  assert.equal(body.outcome, "failed");
  assert.deepEqual(await inventory(cluster.client), []);
});

test("output that is not the probe's own answer is refused", async (t) => {
  for (const [answer, reason] of [
    [() => "", /found 0/],
    [(output: string) => output + output, /found 2/],
    [(output: string, { nonce }: { nonce: string }) => output.replace(nonce, "another"), /found 0/],
    [(_: string, { nonce }: { nonce: string }) => `FORKLAB-PROBE ${nonce} {"service":{"counter":7}}`, /expected shape/],
  ] as const) {
    await t.test(String(reason), async (inner) => {
      const { body } = await smokeOn(await simulatedCluster(inner, { answer }));
      assert.match(body.error!, reason);
      assert.equal(body.outcome, "failed");
      assert.deepEqual(body.cleanup.left, []);
    });
  }
});

test("a capture refused for a moment is asked again, and one refused for good is not waited out for ever", async (t) => {
  await t.test("for a moment", async (inner) => {
    const { body } = await smokeOn(await simulatedCluster(inner, { refusedCaptures: 2 }));
    assert.equal(body.outcome, "passed");
  });
  await t.test("for good", async (inner) => {
    const { body } = await smokeOn(await simulatedCluster(inner, { refusedCaptures: 1000 }), { retryMs: 300 });
    assert.match(body.error!, /has not let the disk go yet/);
    assert.equal(body.proofs.memory, "not-reached");
  });
});

test("only what carries the run's label is removed, and what stays is a failure", async (t) => {
  const cluster = await simulatedCluster(t, { keepsPoint: "refuses" });
  const { client } = cluster;
  await client.network.create({ name: "not-ours" });
  await client.network.create({ name: "another-run", labels: { "forklab-run": "smoke-2" } });
  await client.disk.fromImage("docker.io/library/node:22-alpine", { name: "forklab-source-boot" });
  const theirs = await inventory(client);

  const { body } = await smokeOn(cluster);
  const point = body.resources.find(({ type }) => type === "point")!;
  assert.equal(body.proofs.memory, "passed");
  assert.equal(body.outcome, "failed");
  assert.ok(body.cleanup.left.some(({ id, why }) => id === point.id && why === "the point is held"));
  assert.ok(!body.cleanup.removed.includes(point.id));
  const now = await inventory(client);
  assert.ok(theirs.every((id) => now.includes(id)));
  assert.ok(body.resources.filter(({ type }) => type !== "point").every(({ id }) => !now.includes(id)));
});

test("a removal that is answered as done and did nothing is still reported as left", async (t) => {
  const { body } = await smokeOn(await simulatedCluster(t, { keepsPoint: "pretends" }));
  const point = body.resources.find(({ type }) => type === "point")!;
  assert.match(body.cleanup.left.find(({ id }) => id === point.id)!.why, /still lists this point/);
  assert.ok(!body.cleanup.removed.includes(point.id));
  assert.equal(body.outcome, "failed");
});

test("stopping gives up the wait for a machine and still cleans up", async (t) => {
  const cluster = await simulatedCluster(t, { neverRuns: { name: "forklab-source", why: "no room" } });
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error("the run was stopped")), 300);
  const { body } = await smokeOn(cluster, { waitMs: 60_000, signal: stop.signal });
  // And not that the wait was over.
  assert.equal(body.error, "the run was stopped");
  assert.equal(body.outcome, "failed");
  assert.deepEqual(await inventory(cluster.client), []);
});

test("a call that failed, and one that was got over, are in the events with their code and without a secret", async (t) => {
  const cluster = await simulatedCluster(t);
  let captures = 0;
  const client = altered(cluster.client, { machine: altered(cluster.client.machine, { capture: async (...given: Parameters<typeof cluster.client.machine.capture>) => {
    if (++captures === 1) throw new VirtaxError({ class: "conflict", code: "wrong-phase", message: "not yet" } as never);
    void given;
    throw new VirtaxError({ class: "exhausted", code: "pool-full", message: "the pool has no free segment, password=canary-word" } as never);
  } }) });
  const { body, events } = await smokeOn({ ...cluster, client });
  const problems = events.flatMap((event) => (event.type === "call.problem" ? [event.data] : []));
  const [capture] = problems.filter(({ stage }) => stage.includes("capture"));
  assert.deepEqual([capture!.outcome, capture!.class, capture!.code, capture!.attempts, capture!.message], ["refused", "exhausted", "pool-full", 2, "the pool has no free segment, password=[redacted]"]);
  assert.match(body.error!, /the pool has no free segment, .*exhausted\/pool-full, 2 attempts/);
  assert.equal(body.outcome, "failed");
  assert.ok(!JSON.stringify([body, events]).includes("canary-word"));
  assert.deepEqual(await inventory(cluster.client), []);
});

for (const [cache, dropped, fetched] of [["kept", false, false], ["back", true, false], ["uncounted", true, null]] as const) {
  test(`a marker that may have come from memory is no proof of a disk, and memory is proven all the same: ${cache}`, async (t) => {
    const cluster = await simulatedCluster(t, { cache });
    const { body } = await smokeOn(cluster);
    assert.deepEqual(body.proofs, { memory: "passed", disk: "inconclusive", isolation: "inconclusive", egress: "passed", network: "passed" });
    assert.deepEqual([body.outcome, body.error, body.cleanup.left], ["inconclusive", null, []]);
    assert.deepEqual(failedChecks(body), ["fork-a-reads-its-disk", "fork-b-reads-its-disk", "source-reads-its-disk-again", "fork-b-reads-its-disk-again"]);
    assert.deepEqual(body.checks.find(({ id }) => id === "fork-a-reads-its-disk")!.actual, { pageCacheDropped: dropped, fetched });
    assert.match(formatSmoke(sealSmoke(body)), /disk +INCONCLUSIVE[^]*Note: [^]*Outcome +INCONCLUSIVE/);
    // It vouches for nothing, whatever the file says of itself.
    const live = { ...body, cluster: { build: "made-up", live: true }, outcome: "passed" as const };
    assert.throws(() => acceptProof(sealSmoke(live), { apiSha256: "0".repeat(64), image: body.image, now: new Date() }), /could not tell whether a machine read its disk or its memory/);
    assert.deepEqual(await inventory(cluster.client), []);
  });
}

test("a marker that is wrong is a failure, also where nobody can tell where it came from", async (t) => {
  const { body } = await smokeOn(await simulatedCluster(t, { cache: "kept", emptyForkDisks: true }));
  assert.deepEqual([body.proofs.memory, body.proofs.disk, body.outcome], ["passed", "failed", "failed"]);
});
