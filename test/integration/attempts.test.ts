// What is written down of each attempt of a call to the cluster, and that nobody who fails to write it down changes what is done.
// The cluster is the vendor's in-memory control plane behind a server that loses answers. Every secret here is made up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VirtaxError } from "virtax";
import { eventView } from "../../src/experiment/event-view.ts";
import type { ForkLabEvent } from "../../src/experiment/events.ts";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { CallFailed, Calls, type AttemptRecord, type CallRecord } from "../../src/providers/virtax/calls.ts";
import { VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";

const TOKEN = `ghp_${"A1b2C3d4E5".repeat(4)}`;
const momentary = (message = "it is not ready") => new VirtaxError({ class: "conflict", code: "not-ready", message } as never);
const gone = (message: string) => new VirtaxError({ class: "unavailable", code: "connection-lost", message } as never);

function calls(options: Partial<ConstructorParameters<typeof Calls>[0]> = {}) {
  const [attempts, records]: [AttemptRecord[], CallRecord[]] = [[], []];
  return { attempts, records, calls: new Calls({ callMs: 1000, retryMs: 5000, observe: (record) => void records.push(record), attempt: (record) => void attempts.push(record), ...options }) };
}
const failing = (...errors: unknown[]) => async () => {
  if (errors.length > 0) throw errors.shift();
  return "done";
};

test("each attempt says how it ended, how long it took and how long nothing was done after it, up to the one that was answered", async () => {
  const { calls: asked, attempts, records } = calls();
  const began = performance.now();
  assert.equal(await asked.ask("disk.remove", failing(momentary(), gone(`lost peer=10.9.8.7:443 with token=${TOKEN}`), momentary())), "done");
  const took = performance.now() - began;
  assert.deepEqual(attempts.map(({ ms: _, ...rest }) => rest), [
    { stage: "disk.remove", attempt: 1, outcome: "refused", class: "conflict", code: "not-ready", pauseMs: 100, message: "it is not ready" },
    { stage: "disk.remove", attempt: 2, outcome: "unknown", class: "unavailable", code: "connection-lost", pauseMs: 200, message: "lost with token=[redacted]" },
    { stage: "disk.remove", attempt: 3, outcome: "refused", class: "conflict", code: "not-ready", pauseMs: 400, message: "it is not ready" },
    { stage: "disk.remove", attempt: 4, outcome: "answered", class: null, code: null, pauseMs: null, message: null },
  ]);
  assert.deepEqual(records.map(({ ms: _, ...rest }) => rest), [{ stage: "disk.remove", outcome: "answered", class: null, code: null, attempts: 4, message: null }]);
  // The parts and the pauses make up the whole.
  const sum = attempts.reduce((all, { ms, pauseMs }) => all + ms + (pauseMs ?? 0), 0);
  assert.ok(sum >= 700 && sum <= took + 10 && Math.abs(sum - records[0]!.ms) < 100, `${sum} of ${took}, ${records[0]!.ms}`);
});

test("one that is given up says so, and one that went well at once is not worth a line", async () => {
  const { calls: asked, attempts, records } = calls({ retryMs: 250 });
  await assert.rejects(asked.once("machine.create", failing(momentary(), momentary(), momentary())), CallFailed);
  assert.deepEqual(attempts.map(({ attempt, pauseMs }) => [attempt, pauseMs]), [[1, 100], [2, null]]);
  await assert.rejects(asked.once("machine.create", failing(gone("no answer"))), CallFailed);
  // It may have been done, so there is no second attempt.
  assert.deepEqual(attempts.slice(2).map(({ attempt, outcome, pauseMs }) => [attempt, outcome, pauseMs]), [[1, "unknown", null]]);
  await assert.rejects(asked.wait("machine.running", 1000, failing(momentary())), CallFailed);
  await assert.rejects(asked.wait("machine.running", 50, async (signal) => await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))));
  assert.deepEqual(attempts.slice(3).map(({ stage, attempt, pauseMs }) => [stage, attempt, pauseMs]), [["machine.running", 1, null], ["machine.running", 1, null]]);
  const before = attempts.length + records.length;
  assert.equal(await asked.ask("disk.list", failing()), "done");
  assert.equal(attempts.length + records.length, before);
});

test("whoever cannot write it down stops no call, makes none happen twice and turns no answer into a failure", async () => {
  let done = 0;
  const broken = () => { throw new Error("no space left on device"); };
  const { calls: asked } = calls({ observe: broken, attempt: broken });
  const errors = [momentary(), momentary()];
  const work = async () => {
    if (errors.length > 0) throw errors.shift();
    return ++done;
  };
  assert.deepEqual([await asked.once("machine.create", work), done], [1, 1]);
  await assert.rejects(asked.ask("disk.remove", failing(new VirtaxError({ class: "conflict", code: "other", message: "held" } as never))), /held/);
  // One that cannot write keeps nothing from the other.
  const { calls: half, records } = calls({ attempt: broken });
  await half.ask("disk.remove", failing(momentary()));
  assert.deepEqual(records.map(({ outcome, attempts }) => [outcome, attempts]), [["answered", 2]]);
});

test("over the wire: a lost answer and the one that came are both in the log, and a log that is full keeps nothing from being removed", async (t) => {
  const cluster = await faultyCluster(t);
  const seen: AttemptRecord[] = [];
  const run = new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", runId: "r", callMs: 200, retryMs: 10_000, settleMs: 100, observe: { attempt: (record) => { seen.push(record); throw new Error("the disk is full"); } } });
  await run.boot("source", DEFAULT_IMAGE, ["node", "-e", ""]);
  cluster.faults.set("Machine.List", { how: "unheard", times: 2 });
  cluster.faults.set("Disk.Remove", { how: "unheard", times: 1 });
  const { removed, left } = await run.cleanup();
  assert.deepEqual([removed.length, left], [3, []]);
  const listed = seen.filter(({ stage }) => /machine.*list/i.test(stage));
  assert.deepEqual(listed.map(({ attempt, outcome, pauseMs }) => [attempt, outcome, pauseMs === null]), [[1, "unknown", false], [2, "unknown", false], [3, "answered", true]], JSON.stringify(seen));
  assert.ok(listed[0]!.ms >= 150 && listed[0]!.ms < 2000);
  assert.ok(seen.some(({ stage, outcome }) => /disk.*remove/i.test(stage) && outcome === "answered"));
  // In the log it stands as it was told, since it says nothing else.
  for (const data of seen) assert.deepEqual(eventView({ v: 1, seq: 1, at: "", runId: "r", provider: "virtax", live: false, type: "call.attempt", data } as ForkLabEvent).data, data);
});
