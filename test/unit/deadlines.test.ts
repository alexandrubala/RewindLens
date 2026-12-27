// The one place that reaches into the SDK. A newer SDK has to be looked at before it is trusted with this.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VirtaxError, sdkVersion } from "virtax";
import { Calls, CallFailed, outcomeOf, type CallRecord } from "../../src/providers/virtax/calls.ts";
import { answeredBy, DEADLINES } from "../../src/providers/virtax/transport.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";

const unavailable = (code: "outcome-unknown" | "connection-lost" | "api-unreachable" | "no-leader", message: string = code) => new VirtaxError({ class: "unavailable", code, message } as ConstructorParameters<typeof VirtaxError>[0]);
const momentary = () => new VirtaxError({ class: "conflict", code: "disk-not-let-go", disk: "dsk_1", worker: "worker-1", message: "not yet" });

test("the installed SDK is the one whose deadlines were tried", () => {
  assert.deepEqual([sdkVersion, DEADLINES], ["0.1.21", { enforced: true, why: null }]);
});

test("a deadline ends the call at both ends, and only calls made under it", async (t) => {
  const { client, faults, heardOf } = await faultyCluster(t);
  faults.set("Network.Create", { how: "unheard" });
  await assert.rejects(answeredBy(Date.now() + 200, () => client.network.create({ name: "a" })), (error) => error instanceof VirtaxError && error.failure.code === "timed-out");
  assert.ok(await heardOf("Network.Create"));
  faults.clear();
  assert.equal((await client.network.create({ name: "b" })).name, "b");
});

test("a call whose time was up before it could be sent is not sent", async (t) => {
  const { client, calls } = await faultyCluster(t);
  await assert.rejects(answeredBy(Date.now() - 1, () => client.network.create({ name: "a" })), (error) => {
    assert.equal(outcomeOf(error), "not-sent");
    return true;
  });
  // Long enough for it to arrive, had it been sent.
  await new Promise((done) => setTimeout(done, 200));
  assert.ok(!calls.arrived.includes("Network.Create"));
  assert.deepEqual(await client.network.list(), []);
});

test("something is made a second time only when the first call surely made nothing", async () => {
  for (const [failure, asked, outcome] of [
    [unavailable("outcome-unknown"), 1, "unknown"],
    [unavailable("connection-lost"), 1, "unknown"],
    [new Error("the answer could not be read"), 1, "unknown"],
    [unavailable("api-unreachable"), 2, "not-sent"],
    [unavailable("no-leader"), 2, "not-sent"],
    [momentary(), 2, "refused"],
    [new VirtaxError({ class: "exhausted", code: "over-limit", message: "no" } as never), 1, "refused"],
  ] as const) {
    let count = 0;
    const calls = new Calls({ callMs: 1000, retryMs: 150 });
    await assert.rejects(calls.once("disk.copy", async () => { count++; throw failure; }), (error) => {
      assert.ok(error instanceof CallFailed);
      assert.deepEqual([count, error.record.outcome, error.record.attempts], [asked, outcome, asked], failure.message);
      return true;
    });
  }
});

test("what changes nothing is asked again after any lost answer, and that is on record", async () => {
  const records: CallRecord[] = [];
  let count = 0;
  const calls = new Calls({ callMs: 1000, retryMs: 5000, observe: (record) => void records.push(record) });
  const answer = await calls.ask("machine.list", async () => {
    if (++count < 3) throw unavailable("connection-lost");
    return "all of them";
  });
  assert.equal(answer, "all of them");
  assert.deepEqual(records.map(({ stage, outcome, attempts, code }) => [stage, outcome, attempts, code]), [["machine.list", "answered", 3, null]]);
});

test("whoever stops waiting still learns how the call ended", async () => {
  // Work that knows no deadline, as with an SDK that takes none.
  const calls = new Calls({ callMs: 20, retryMs: 0 });
  let late: Promise<string> | undefined;
  await assert.rejects(
    calls.once("machine.create", () => new Promise<string>((resolve) => setTimeout(() => resolve("mch_late"), 1300)), (answer) => (late = answer)),
    /no answer within 20 ms \(machine\.create: without an answer/,
  );
  assert.equal(await late, "mch_late");
});

test("an address that gRPC adds to a failure is not kept", async () => {
  const calls = new Calls({ callMs: 1000, retryMs: 0 });
  await assert.rejects(
    calls.ask("machine.get", async () => { throw unavailable("connection-lost", "Deadline exceeded after 0.3s,metadata filters: 0.001s,remote_addr=192.0.2.7:7400"); }),
    (error) => error instanceof CallFailed && !error.message.includes("192.0.2.7") && /Deadline exceeded after 0\.3s/.test(error.message),
  );
});

test("a record of a failure keeps its class, code, stage and outcome, and nothing that must not be read", async () => {
  const records: CallRecord[] = [];
  const calls = new Calls({ callMs: 1000, retryMs: 0, observe: (record) => void records.push(record) });
  const said = "No connection established. Last error: connect ECONNREFUSED 192.0.2.7:7400 (token=canary-token, postgres" + "://app:canary-password@db.internal/x)";
  await assert.rejects(calls.once("fork-a.machine.create", async () => { throw unavailable("connection-lost", said); }), (error) => error instanceof CallFailed && !/canary|192\.0\.2\.7/.test(error.message));
  await assert.rejects(calls.ask("disk.get", async () => { throw new VirtaxError({ class: "exhausted", code: "over-limit", message: "secret=canary-2, 65 labels" } as never); }), /65 labels/);
  await assert.rejects(calls.wait("point.ready", 1000, async () => { throw unavailable("outcome-unknown", "authorization: Bearer canary-3"); }), CallFailed);
  assert.deepEqual(records.map(({ ms: _, ...record }) => record), [
    { stage: "fork-a.machine.create", outcome: "unknown", class: "unavailable", code: "connection-lost", attempts: 1, message: "No connection established. Last error: connect ECONNREFUSED [address] (token=[redacted], [redacted]db.internal/x)" },
    { stage: "disk.get", outcome: "refused", class: "exhausted", code: "over-limit", attempts: 1, message: "secret=[redacted], 65 labels" },
    { stage: "point.ready", outcome: "unknown", class: "unavailable", code: "outcome-unknown", attempts: 1, message: "authorization: [redacted]" },
  ]);
  assert.ok(records.every(({ ms }) => Number.isInteger(ms) && ms >= 0));
});

test("a code that the SDK made up from the words of a refusal is not kept, and every other one is", async () => {
  const codes: (string | null)[] = [];
  const calls = new Calls({ callMs: 1000, retryMs: 0, observe: ({ code }) => void codes.push(code) });
  for (const [code, message] of [["denied-for-canary-key", "Denied for canary/key"], ["no-room", "no worker has room for the machine"], ["internal", "internal"], ["wrong-phase", "Wrong phase of mch_1"]]) {
    await assert.rejects(calls.ask("machine.get", async () => { throw new VirtaxError({ class: "forbidden", code, message, proposed: true } as never); }), CallFailed);
  }
  assert.deepEqual(codes, ["unlisted", "no-room", "internal", "wrong-phase"]);
});
