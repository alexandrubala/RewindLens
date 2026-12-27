// SIMULATED. What only looks at a cluster, on one that does not answer: over real gRPC, to the vendor's in-memory control plane. Such
// a call used to hold on to the run and to its machines for as long as the cluster kept it waiting, and a stop did not end it.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { ControlOptions } from "virtax/testing";
import { openCluster } from "../../src/live/connection.ts";
import { labelledOn } from "../../src/providers/leftovers.ts";
import { CallFailed, Calls } from "../../src/providers/virtax/calls.ts";
import { answeredBy, endedBy } from "../../src/providers/virtax/transport.ts";
import { RUN_LABEL, VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { faultyCluster, type FaultyCluster } from "../support/faulty-cluster.ts";
import { inventory, simulatedCluster, smokeOn, type SimulatedCluster } from "../support/simulated-cluster.ts";

const SOON = { timeout: 30_000 };
const QUICK = { callMs: 400, retryMs: 0, waitMs: 5000 } as const;

/** A simulated cluster with programs in its machines, behind a server that can lose answers. */
async function lossy(t: TestContext, handlers: NonNullable<ControlOptions["handlers"]> = {}): Promise<{ readonly simulated: SimulatedCluster; readonly server: FaultyCluster }> {
  let server!: FaultyCluster;
  const simulated = await simulatedCluster(t, {}, async (t, options) => (server = await faultyCluster(t, { ...options, handlers })));
  return { simulated, server };
}
/** A look that this file takes by itself, and not the code under test. */
const look = <Result>(work: () => Promise<Result>): Promise<Result> => answeredBy(Date.now() + 10_000, work);

describe("a smoke test whose looks are not answered", () => {
  /** By how many commands ran and how many machines there were before it, since the same is asked earlier for other reasons. */
  const LOOKS: readonly (readonly [what: string, method: string, stage: RegExp, commands: number, machines: number, only?: (request: any) => boolean])[] = [
    ["the files that are stored", "Fs.List", /\(source\.fs\.list:/, 0, 0],
    ["the machines", "Machine.Get", /\(machine\.get:/, 6, 0],
    ["a network", "Network.Get", /\(network\.get:/, 9, 5],
    // The SDK has no call for this. It asks for the machines on a network.
    ["who is on a network", "Machine.List", /\(network\.members:/, 9, 5, ({ network }) => Boolean(network)],
  ];
  for (const [what, method, stage, commands, machines, only = () => true] of LOOKS) {
    test(`${what}: it ends, says which look it was, does not pass, and leaves nothing`, SOON, async (t) => {
      const { simulated, server } = await lossy(t);
      let begun = 0;
      // No more than there are looks at once, or stopping the machines at the end would have no answer either.
      server.faults.set(method, { how: "unheard", times: method === "Machine.Get" ? 3 : 4, only: (request) => simulated.ran.length >= commands && server.calls.done.filter((name) => name === "Machine.Create").length >= machines && only(request) && (begun ||= performance.now(), true) });
      const { body } = await smokeOn(simulated, QUICK);
      assert.ok(begun > 0, "it was never asked");
      assert.ok(performance.now() - begun < 8000, "it held the test for too long");
      assert.match(body.error ?? "", stage);
      assert.match(body.error ?? "", /timed-out/);
      assert.deepEqual([body.outcome, body.cleanup.left, await inventory(server.client)], ["failed", [], []]);
      assert.ok(Object.values(body.proofs).some((proof) => proof !== "passed"));
      assert.ok(await server.heardOf(method), "the server was not told that nobody waits any more");
    });
  }

  test("a stop ends such a look at once, and cleaning up does not wait for it", SOON, async (t) => {
    const { simulated, server } = await lossy(t);
    const stop = new AbortController();
    let stopped = 0;
    server.faults.set("Fs.List", { how: "unheard", only: () => (setTimeout(() => ((stopped = performance.now()), stop.abort(new Error("Ctrl-C"))), 50), true) });
    // The look alone would have had 20 s.
    const { body, events } = await smokeOn(simulated, { ...QUICK, callMs: 20_000, signal: stop.signal });
    assert.ok(stopped > 0 && performance.now() - stopped < 5000, `cleaning up was over ${performance.now() - stopped} ms after the stop`);
    assert.deepEqual([body.outcome, body.error, body.cleanup.left, await inventory(server.client)], ["failed", "Ctrl-C", [], []]);
    assert.ok(await server.heardOf("Fs.List"));
    assert.ok(events.some(({ type }) => type === "cleanup.finished"));
  });

  test("a directory without end is not read to the end, and does not pass for the one file that belongs there", SOON, async (t) => {
    let sent = 0;
    const list = async (call: any) => {
      for (; !call.cancelled && sent < 200_000; sent++) if (!call.write({ name: Buffer.from(sent === 0 ? "marker.txt" : `f${sent}`), path: Buffer.from("/forklab/x"), type: "ENTRY_TYPE_FILE", target: "ENTRY_TYPE_FILE" })) await new Promise((later) => (call.once("drain", later), call.once("cancelled", later)));
      call.end();
    };
    const { simulated, server } = await lossy(t, { "Fs.List": list });
    const { body } = await smokeOn(simulated, QUICK);
    const check = body.checks.find(({ id }) => id === "source-stores-only-the-marker")!;
    assert.deepEqual([check.pass, check.actual, body.outcome, body.proofs.disk], [false, "more than 100 entries", "failed", "failed"]);
    assert.ok(sent > 100 && sent < 100_000, `${sent} entries were sent`);
    assert.ok(await server.heardOf("Fs.List"));
    assert.deepEqual([body.cleanup.left, await inventory(server.client)], [[], []]);
  });
});

describe("the list of what runs left behind", () => {
  test("fails when one of its parts has no answer, and does not pass for a shorter list", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    await new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", runId: "run-1" }).boot("source", DEFAULT_IMAGE, ["node"]);
    for (const [method, stage] of [["Machine.List", "machine.list"], ["Point.List", "point.list"], ["Disk.List", "disk.list"], ["Network.List", "network.list"]] as const) {
      cluster.faults.clear();
      cluster.faults.set(method, { how: "unheard" });
      const began = performance.now();
      await assert.rejects(labelledOn(cluster.client, RUN_LABEL, new Calls({ callMs: 200, retryMs: 0 })), (error: Error) => error instanceof CallFailed && error.record.stage === stage && error.record.code === "timed-out");
      assert.ok(performance.now() - began < 3000);
      assert.ok(await cluster.heardOf(method));
    }
    cluster.faults.clear();
    assert.equal((await labelledOn(cluster.client, RUN_LABEL)).length, 3);
  });

  test("a refusal is a refusal, and nothing found is not said", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    cluster.faults.set("Disk.List", { how: "no-route" });
    await assert.rejects(labelledOn(cluster.client, RUN_LABEL, new Calls({ callMs: 1000, retryMs: 0 })), /disk\.list: refused/);
  });
});

describe("calling a call off", () => {
  test("ends a look at the server, and leaves alone what makes something", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    const stop = new AbortController();
    const calls = new Calls({ callMs: 1500, retryMs: 0, signal: stop.signal });
    cluster.faults.set("Machine.List", { how: "unheard" });
    cluster.faults.set("Network.Create", { how: "unheard" });
    const looking = assert.rejects(calls.read("machine.list", () => cluster.client.machine.list()), /^Error: enough$/);
    const making = assert.rejects(calls.once("network.create", () => cluster.client.network.create({ name: "n" })), /without an answer, so whether it was done is not known/);
    while (cluster.calls.arrived.length < 2) await sleep(5);
    stop.abort(new Error("enough"));
    await looking;
    assert.ok(await cluster.heardOf("Machine.List"));
    // It may be done all the same. So it is waited for until its own deadline, and what comes of it is known or said to be unknown.
    assert.ok(!cluster.calls.cancelled.includes("Network.Create"));
    await making;
    assert.ok(await cluster.heardOf("Network.Create"));
  });

  test("before it was sent keeps it from being sent", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    await look(() => cluster.client.machine.list());
    const before = cluster.calls.arrived.length;
    await assert.rejects(endedBy(AbortSignal.abort(), () => look(() => cluster.client.machine.list())), /nobody waits for this answer any more/);
    assert.equal(cluster.calls.arrived.length, before);
  });
});

/** Last, since it holds for the whole process from then on, as it does for one that has opened a real cluster. */
test("once calls without a deadline are refused, a whole smoke test still passes, and one written past the rules is not sent", SOON, async (t) => {
  const { simulated, server } = await lossy(t);
  // Opened the way a run opens one. It wants TLS and the server here has none, so nothing comes of it but the rule.
  await assert.rejects(openCluster({ api: "127.0.0.1", apiKey: "made-up", apiSha256: "", transport: "tls" }));
  const { body } = await smokeOn(simulated, { callMs: 5000 });
  assert.deepEqual([body.error, body.outcome, body.cleanup.left], [null, "passed", []]);
  const before = server.calls.arrived.length;
  for (const forgotten of [() => server.client.machine.list(), () => server.client.network.create({ name: "n" }), async () => { for await (const _ of server.client.machine.watch("mch_x")) break; }]) {
    await assert.rejects(async () => await forgotten(), /was begun without a time limit, so it was not sent/);
  }
  assert.equal(server.calls.arrived.length, before);
  assert.deepEqual(await look(() => inventory(server.client)), []);
  assert.equal((await labelledOn(server.client, RUN_LABEL)).length, 0);
});
