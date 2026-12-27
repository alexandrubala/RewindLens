// Calls to the cluster that are never answered. Before, each of these held on to the run, and to its machines, for ever.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { identify } from "../../src/live/connection.ts";
import { VirtaxProvider } from "../../src/providers/virtax/virtax-provider.ts";
import { VirtaxRun, type VirtaxRunOptions } from "../../src/providers/virtax/virtax-run.ts";
import type { CallRecord } from "../../src/providers/virtax/calls.ts";
import { inventory } from "../support/simulated-cluster.ts";
import { faultyCluster, type FaultyCluster } from "../support/faulty-cluster.ts";

const COMMAND = ["node", "-e", ""];
const QUICK = { callMs: 250, waitMs: 700, retryMs: 300, teardownMs: 10_000 } as const;
/** Enough for a slow computer, and far below what a call that nobody ends would take. */
const SOON = { timeout: 30_000 };

function runOn({ client }: FaultyCluster, options: Partial<VirtaxRunOptions> = {}) {
  const calls: CallRecord[] = [];
  return { calls, run: new VirtaxRun({ client, cluster: "vendor-fake", runId: "run-1", ...QUICK, observe: { call: (record) => void calls.push(record) }, ...options }) };
}

describe("a call that is never answered", () => {
  for (const [method, stage] of [
    ["Network.Create", "source.network.create"],
    ["Disk.FromImage", "source.disk.fromImage"],
    ["Machine.Create", "source.machine.create"],
  ] as const) {
    for (const how of ["unheard", "unanswered"] as const) {
      test(`${method}, ${how}: the boot ends, the server is told, and what was made is found and removed`, SOON, async (t) => {
        const cluster = await faultyCluster(t);
        cluster.faults.set(method, { how });
        const { run, calls } = runOn(cluster);
        await assert.rejects(run.boot("source", DEFAULT_IMAGE, COMMAND), /without an answer, so whether it was done is not known/);
        // One call, since a second one could make a second thing.
        assert.equal(cluster.calls.arrived.filter((name) => name === method).length, 1);
        assert.ok(await cluster.heardOf(method));
        const [failed] = calls;
        assert.deepEqual([failed!.stage.endsWith(stage), failed!.outcome, failed!.class, failed!.code, failed!.attempts], [true, "unknown", "unavailable", "timed-out", 1]);
        await run.cleanup();
        assert.deepEqual(await inventory(cluster.client), []);
      });
    }
  }

  for (const [method, act] of [
    ["Machine.Capture", async (run: VirtaxRun) => run.capture(await run.boot("source", DEFAULT_IMAGE, COMMAND), "point")],
    ["Disk.Copy", async (run: VirtaxRun) => run.fork(await run.capture(await run.boot("source", DEFAULT_IMAGE, COMMAND), "point"), "fork")],
  ] as const) {
    test(`${method}: asked once, and what was made without an answer is removed`, SOON, async (t) => {
      const cluster = await faultyCluster(t);
      cluster.faults.set(method, { how: "unanswered" });
      const { run } = runOn(cluster);
      await assert.rejects(act(run), /whether it was done is not known/);
      assert.equal(cluster.calls.done.filter((name) => name === method).length, 1);
      await run.cleanup();
      assert.deepEqual(await inventory(cluster.client), []);
    });
  }

  test("a machine that is watched and never read ends with the wait for it", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    cluster.faults.set("Machine.Get", { how: "unheard" });
    const { run } = runOn(cluster);
    await assert.rejects(run.boot("source", DEFAULT_IMAGE, COMMAND), /did not run within 700 ms; the cluster gives no reason/);
    await run.cleanup();
  });

  test("a disk and a point that never answer whether they are ready do too", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    cluster.faults.set("Disk.Ready", { how: "unheard" });
    await assert.rejects(runOn(cluster).run.boot("source", DEFAULT_IMAGE, COMMAND), /it was not ready within 700 ms/);
    cluster.faults.clear();
    const { run } = runOn(cluster);
    const source = await run.boot("other", DEFAULT_IMAGE, COMMAND);
    cluster.faults.set("Point.Ready", { how: "unheard" });
    await assert.rejects(run.capture(source, "point"), /point\.ready took longer than 700 ms/);
    await run.cleanup();
    assert.deepEqual(await inventory(cluster.client), []);
  });

  test("being told to stop makes nothing more, and waits for the open call no longer than its deadline", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    cluster.faults.set("Disk.FromImage", { how: "unheard" });
    const stop = new AbortController();
    const { run } = runOn(cluster, { signal: stop.signal });
    const booting = assert.rejects(run.boot("source", DEFAULT_IMAGE, COMMAND));
    setTimeout(() => stop.abort(new Error("the run was stopped")), 50);
    await booting;
    await assert.rejects(run.boot("next", DEFAULT_IMAGE, COMMAND), /the run was stopped/);
    assert.ok(!cluster.calls.arrived.includes("Machine.Create"));
    // Whoever stops the run does not stop the cleaning up.
    await run.cleanup();
    assert.deepEqual(await inventory(cluster.client), []);
  });

  test("the files in a machine", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    const provider = new VirtaxProvider({ client: cluster.client, cluster: "vendor-fake", image: DEFAULT_IMAGE, runId: "run-1", ...QUICK });
    const machine = await provider.provision("source", new Map([["a.txt", Buffer.from("a")]]));
    cluster.faults.set("Fs.List", { how: "unheard" });
    await assert.rejects(provider.evidence(machine), /fs\.list/);
    await provider.cleanup();
    assert.deepEqual(await inventory(cluster.client), []);
  });

  test("the first question to a cluster", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    cluster.faults.set("Cluster.Version", { how: "unheard" });
    await assert.rejects(identify(cluster.client, "", 200), /cluster\.version/);
  });
});

describe("removing things from a cluster that does not answer", () => {
  for (const [method, why] of [
    ["Machine.List", /^any machine labelled forklab-run=run-1/],
    ["Machine.Stop", /^mch_/],
    ["Machine.Remove", /^mch_/],
    ["Disk.Remove", /^dsk_/],
    ["Network.Remove", /^net_/],
  ] as const) {
    test(`${method}: it ends, and nothing is said to be gone that may be there`, SOON, async (t) => {
      const cluster = await faultyCluster(t);
      const { run } = runOn(cluster);
      await run.boot("source", DEFAULT_IMAGE, COMMAND);
      cluster.faults.set(method, { how: "unheard" });
      const { left } = await run.cleanup();
      assert.ok(left.some(({ id }) => why.test(id)), JSON.stringify(left));
      // The cluster is itself again, and so the same call removes the rest.
      cluster.faults.clear();
      assert.deepEqual((await run.cleanup()).left, []);
      assert.deepEqual(await inventory(cluster.client), []);
    });
  }

  test("it has a budget of its own, and what did not fit in is reported", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    const { run } = runOn(cluster, { teardownMs: 600, callMs: 400, retryMs: 5000 });
    await run.boot("source", DEFAULT_IMAGE, COMMAND);
    cluster.faults.set("Machine.List", { how: "unheard" });
    const began = performance.now();
    const { left } = await run.cleanup();
    assert.ok(performance.now() - began < 6000);
    assert.ok(left.some(({ why }) => /600 ms for removing things are used up/.test(why)), JSON.stringify(left));
  });

  test("a removal whose answer was lost is asked again, and counts as done when the thing is gone", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    const { run } = runOn(cluster, { retryMs: 5000 });
    const { id } = await run.boot("source", DEFAULT_IMAGE, COMMAND);
    cluster.faults.set("Machine.Remove", { how: "unanswered", times: 1 });
    const { removed, left } = await run.cleanup();
    assert.deepEqual([removed.includes(id), left], [true, []]);
    assert.equal(cluster.calls.done.filter((name) => name === "Machine.Remove").length, 2);
  });
});
