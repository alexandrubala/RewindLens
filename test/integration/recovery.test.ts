// What is left of runs that were killed, or that never learned whether something was made. The command line is the real one,
// and it talks over real gRPC to the vendor's in-memory control plane in this process, which outlives it as a cluster would.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFile, mkdir, readdir, readFile, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { outcomeOf, runSmoke } from "../../src/live/smoke.ts";
import { fileJournal, Journal, OWNER_LABEL } from "../../src/providers/virtax/journal.ts";
import { assertRecoverable, carryOut, digestOfPlan, formatUnfinished, planFor, PlanChanged, readJournal, stillGoing, thisProcess, unfinishedIn, type Confirmed } from "../../src/providers/virtax/recovery.ts";
import { PristineDisk } from "../../src/providers/virtax/pristine-disk.ts";
import { VirtaxLab } from "../../src/providers/virtax/virtax-lab.ts";
import { VirtaxProvider } from "../../src/providers/virtax/virtax-provider.ts";
import { VirtaxRun, type VirtaxRunOptions } from "../../src/providers/virtax/virtax-run.ts";
import { anotherPort } from "../support/another-port.ts";
import { faultyCluster, type FaultyCluster } from "../support/faulty-cluster.ts";
import { ROOT, temporary } from "../support/index.ts";
import { inventory } from "../support/simulated-cluster.ts";

const COMMAND = ["node", "-e", ""];
const QUICK = { callMs: 250, waitMs: 700, retryMs: 300, teardownMs: 10_000, settleMs: 300 } as const;
const SOON = { timeout: 60_000 };
const SHA = "a".repeat(64);

const runOn = ({ client }: FaultyCluster, options: Partial<VirtaxRunOptions> = {}) => new VirtaxRun({ client, cluster: "vendor-fake", runId: "run-1", ...QUICK, ...options });
const kept = (path: string, run = "run-1") => fileJournal(path, { run, apiSha256: SHA, build: "made-up", process: thisProcess() });
/** As if the process of the journal were gone: no process has this number for long, and none began then. */
const ended = async (path: string) => {
  const [header, ...rest] = (await readFile(path, "utf8")).split("\n");
  const line = JSON.parse(header!);
  await writeFile(path, [JSON.stringify({ ...line, process: { ...line.process, startedAt: "long ago" } }), ...rest].join("\n"));
  return readJournal(path);
};
/** Removes what the plan says as it is now. Whoever calls this has read it. */
const recovered = async (path: string, { client }: Pick<FaultyCluster, "client">, more: Partial<Confirmed> = {}) =>
  await carryOut({ path, client, apiSha256: SHA, digest: digestOfPlan(await planFor(readJournal(path), client)), waitMs: 5000, settleMs: 300, ...more });
/** Writes lines into a journal as another process would have, long ago. */
const note = async (path: string, ...lines: object[]) => await appendFile(path, lines.map((line) => `${JSON.stringify({ at: "2020-01-01T00:00:00.000Z", ...line })}\n`).join(""));
/** A process of this computer that has ended. */
const DEAD = { ...thisProcess(), startedAt: "long ago" };

describe("a call without an answer", () => {
  test("is written down before it is made, for its owner alone to read", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    const path = join(await temporary(t), "run-1.jsonl");
    const seen: string[] = [];
    // The server looks at the file at the moment the call arrives.
    const { readFileSync } = await import("node:fs");
    for (const [method, kind] of [["Network.Create", "network"], ["Disk.FromImage", "disk"], ["Machine.Create", "machine"]]) {
      cluster.faults.set(method!, { how: "late", only: () => (seen.push(`${method} ${readFileSync(path, "utf8").trim().split("\n").find((line) => line.includes(`"kind":"${kind}"`))}`), false) });
    }
    const run = runOn(cluster, { journal: kept(path) });
    const machine = await run.boot("source", DEFAULT_IMAGE, COMMAND);
    assert.equal(seen.length, 3);
    // The first two are asked for at once.
    seen.sort();
    assert.match(seen[2]!, /^Network\.Create .*"ask":\{"run":"run-1","kind":"network","name":"forklab-source-net"\}/);
    assert.match(seen[0]!, /^Disk\.FromImage .*"kind":"disk","name":"forklab-source-boot"/);
    assert.match(seen[1]!, /^Machine\.Create .*"kind":"machine","name":"forklab-source"/);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const { header, entries } = readJournal(path);
    assert.deepEqual(entries.open().map(({ kind, state }) => `${kind} ${state}`).sort(), ["disk made", "machine made", "network made"]);
    assert.equal((await cluster.client.machine.get(machine)).labels?.[OWNER_LABEL], header.owner);
    await run.cleanup();
    assert.deepEqual(readJournal(path).entries.open(), []);
  });

  test("is not made when it cannot be written down, and removing goes on", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    let full = false;
    const journal = new Journal({ owner: "o".repeat(36), write: () => { if (full) throw new Error("ENOSPC: no space left on device, write"); } });
    const run = runOn(cluster, { journal });
    await run.boot("source", DEFAULT_IMAGE, COMMAND);
    full = true;
    const arrived = cluster.calls.arrived.length;
    await assert.rejects(run.boot("next", DEFAULT_IMAGE, COMMAND), /not asked for: ENOSPC/);
    assert.ok(!cluster.calls.arrived.slice(arrived).some((name) => /Create|FromImage/.test(name)));
    // Everything is gone, and the file still has it open. So this is no clean end, and the receipt says why.
    const { left } = await run.cleanup();
    assert.deepEqual(await inventory(cluster.client), []);
    assert.deepEqual(left.map(({ id }) => id), ["the journal of run-1"]);
    assert.match(left[0]!.why, /still open in it: ENOSPC/);
  });

  test("that is done late is found by the cleanup that waits for it", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    cluster.faults.set("Disk.FromImage", { how: "late", ms: 1200 });
    const run = runOn(cluster, { settleMs: 8000 });
    await assert.rejects(run.boot("source", DEFAULT_IMAGE, COMMAND), /not known/);
    assert.ok(!cluster.calls.done.includes("Disk.FromImage"));
    const { left, removed } = await run.cleanup();
    assert.ok(cluster.calls.done.includes("Disk.FromImage"));
    assert.deepEqual([left, removed.filter((id) => id.startsWith("dsk_")).length, await inventory(cluster.client)], [[], 1, []]);
  });

  test("that has not come by then is reported, and never called gone", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    cluster.faults.set("Machine.Create", { how: "unheard" });
    const run = runOn(cluster);
    await assert.rejects(run.boot("source", DEFAULT_IMAGE, COMMAND));
    const { left } = await run.release("source");
    assert.deepEqual(left.map(({ id }) => id), ["machine forklab-source"]);
    assert.match(left[0]!.why, /without an answer.*it may still come/);
    // Another machine of that name could not be told apart from it.
    await assert.rejects(run.boot("source", DEFAULT_IMAGE, COMMAND), /a machine called forklab-source is still there, or may be/);
    assert.equal((await run.cleanup()).left.length, 1);
  });
});

describe("runs beside each other", () => {
  test("two that go on at once remove their own things only", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    const directory = await temporary(t);
    const [one, two] = ["run-1", "run-2"].map((runId) => runOn(cluster, { runId, journal: kept(join(directory, `${runId}.jsonl`), runId) }));
    const [, theirs] = await Promise.all([one!.boot("source", DEFAULT_IMAGE, COMMAND), two!.boot("source", DEFAULT_IMAGE, COMMAND)]);
    assert.deepEqual((await one!.cleanup()).left, []);
    assert.equal((await inventory(cluster.client)).length, 3);
    assert.equal((await cluster.client.machine.get(theirs!)).phase, "running");
    await two!.cleanup();
  });

  test("a run that goes on is never recovered, and neither is one of another cluster", async (t) => {
    const path = join(await temporary(t), "run-1.jsonl");
    kept(path);
    const journal = readJournal(path);
    assert.throws(() => assertRecoverable(journal, SHA), /run run-1 may not be over: its process, \d+, is still going\. Nothing was looked at or removed/);
    const over = await ended(path);
    assert.doesNotThrow(() => assertRecoverable(over, SHA));
    assert.throws(() => assertRecoverable(over, "b".repeat(64)), /was on another cluster/);
  });

  test("whatever cannot be told of a process counts as going on", () => {
    const mine = thisProcess();
    assert.match(stillGoing(mine)!, /is still going$/);
    assert.match(stillGoing({ ...mine, startedAt: null })!, /or another one that has its number/);
    assert.equal(stillGoing(DEAD), null);
    // Also where that number, with that beginning, is nobody's here.
    assert.match(stillGoing({ ...DEAD, host: "another.example" })!, /on another computer, another\.example, and nothing here can show that its process has ended/);
    assert.match(stillGoing({ ...DEAD, space: "pid:[1]" })!, /in another container/);
  });

  test("a run of another computer is refused however long it was silent, until it has said itself that it is over", async (t) => {
    const path = join(await temporary(t), "run-1.jsonl");
    kept(path);
    const [header, ...rest] = (await readFile(path, "utf8")).split("\n");
    const line = JSON.parse(header!);
    await writeFile(path, [JSON.stringify({ ...line, process: { ...line.process, host: "another.example" } }), ...rest].join("\n"));
    await utimes(path, new Date("2020-01-01"), new Date("2020-01-01"));
    assert.throws(() => assertRecoverable(readJournal(path), SHA), /may not be over: it was begun on another computer, another\.example, and nothing here can show/);
    await note(path, { ended: true });
    assert.doesNotThrow(() => assertRecoverable(readJournal(path), SHA));
  });

  test("a run says that it is over when something is left open, and asks for nothing after that", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    const path = join(await temporary(t), "run-1.jsonl");
    const journal = kept(path);
    const run = runOn(cluster, { journal });
    cluster.faults.set("Network.Create", { how: "late", ms: 1200 });
    await assert.rejects(run.boot("source", DEFAULT_IMAGE, COMMAND));
    await run.cleanup();
    assert.deepEqual(journal.end().map(({ name }) => name), ["forklab-source-net"]);
    const size = (await stat(path)).size;
    const { entries } = readJournal(path);
    assert.deepEqual([entries.ended, entries.closed], [true, false]);
    await assert.rejects(run.boot("next", DEFAULT_IMAGE, COMMAND), /this run has ended/);
    // An answer that comes now is written into no file, since this one is closed and its number may be another's.
    for (const until = Date.now() + 5000; !cluster.calls.done.includes("Network.Create") && Date.now() < until; ) await new Promise((later) => setTimeout(later, 20));
    assert.equal((await stat(path)).size, size);
  });
});

describe("recovery", () => {
  /** A cluster with what is left of run-1, something with its label that is not its own, and all of run-2. */
  async function abandoned(t: TestContext) {
    const cluster = await faultyCluster(t);
    const path = join(await temporary(t), "run-1.jsonl");
    const run = runOn(cluster, { journal: kept(path) });
    const machine = await run.boot("source", DEFAULT_IMAGE, COMMAND);
    await run.capture(machine, "point");
    await runOn(cluster, { runId: "run-2" }).boot("source", DEFAULT_IMAGE, COMMAND);
    const { client } = cluster;
    const labelled = await client.network.create({ name: "forklab-source-net", labels: { "forklab-run": "run-1" } });
    const { owner } = readJournal(path).header;
    const unknown = await client.network.create({ name: "somebody-elses", labels: { "forklab-run": "run-1", [OWNER_LABEL]: owner } });
    return { cluster, path, machine, others: [labelled.id, unknown.id] as string[] };
  }

  test("a plan names what the journal knows, removes nothing, and only what it names is removed", SOON, async (t) => {
    const { cluster, path, machine, others } = await abandoned(t);
    const { client } = cluster;
    const before = await inventory(client);
    const journal = await ended(path);
    const plan = await planFor(journal, client);
    assert.deepEqual(plan.remove.map(({ kind, name }) => `${kind} ${name}`), ["machine forklab-source", "point forklab-point", "disk forklab-source-boot", "network forklab-source-net"]);
    assert.ok(plan.remove.some(({ id }) => id === machine.id));
    const reasons = Object.fromEntries(plan.stays.map(({ id, why }) => [id, why]));
    assert.match(reasons[others[0]!]!, /does not carry the mark/);
    assert.match(reasons[others[1]!]!, /the journal does not know it/);
    assert.deepEqual(await inventory(client), before);
    assert.equal(digestOfPlan(await planFor(journal, client)), digestOfPlan(plan));

    const theirs = (await client.machine.list({ labels: { "forklab-run": "run-2" } })).map(({ id }) => id);
    const { removed, left, closed, stays } = await recovered(path, cluster);
    assert.deepEqual([removed.length, left, closed], [4, [], true]);
    // What stays is said again at the end, since it carries the label of the run.
    assert.deepEqual(stays.map(({ id }) => id).sort(), [...others].sort());
    const after = await inventory(client);
    assert.deepEqual([...others, ...theirs].filter((id) => !after.includes(id)), []);
    assert.equal(after.length, 3 + 2);
    assert.ok(readJournal(path).entries.closed);
    assert.deepEqual(unfinishedIn(join(path, "..")).unfinished, []);
  });

  test("a plan that no longer holds has another digest", SOON, async (t) => {
    const { cluster: { client }, path, machine } = await abandoned(t);
    const journal = await ended(path);
    const before = digestOfPlan(await planFor(journal, client));
    await client.machine.stop(machine, { force: true, wait: true });
    assert.equal(digestOfPlan(await planFor(journal, client)), before);
    await client.machine.remove(machine);
    const now = await planFor(journal, client);
    assert.notEqual(digestOfPlan(now), before);
    assert.deepEqual(now.gone.map(({ id }) => id), [machine.id]);
  });

  test("a call that may still come keeps the journal open, also one whose last line was cut off", SOON, async (t) => {
    const { cluster, path } = await abandoned(t);
    await ended(path);
    await appendFile(path, `${JSON.stringify({ at: new Date().toISOString(), n: 90, ask: { run: "run-1", kind: "machine", name: "forklab-late" } })}\n{"at":"2026-12-27T00:00:00Z","n":91,"as`);
    const torn = readJournal(path);
    const plan = await planFor(torn, cluster.client);
    assert.deepEqual(plan.unseen.map(({ name }) => name), ["forklab-late"]);
    const { closed, left } = await recovered(path, cluster);
    assert.deepEqual([closed, left], [false, []]);
    // The line that was cut off is kept as such, and what came after it can be read.
    assert.match(await readFile(path, "utf8"), /"n":91,"as CUT OFF\n/);
    const again = readJournal(path);
    assert.deepEqual([again.entries.closed, again.entries.open().map(({ name }) => name)], [false, ["forklab-late"]]);
  });

  test("a journal that is damaged, no journal, or a link is refused and reported", async (t) => {
    const directory = await temporary(t);
    const path = join(directory, "run-1.jsonl");
    kept(path);
    const [header] = (await readFile(path, "utf8")).split("\n");
    await writeFile(join(directory, "damaged.jsonl"), `${header}\nnot json\n{"closed":true}\n`);
    await writeFile(join(directory, "other.jsonl"), "{}\n");
    await symlink(path, join(directory, "link.jsonl"));
    const { unfinished, unreadable } = unfinishedIn(directory);
    assert.deepEqual([unfinished.length, unreadable.map(({ name }) => name)], [1, ["damaged.jsonl", "link.jsonl", "other.jsonl"]]);
    assert.match(unreadable[0]!.why, /line 2 is damaged/);
    assert.deepEqual(unfinishedIn(join(directory, "nowhere")), { unfinished: [], unreadable: [], vouched: [] });
    assert.throws(() => kept(path), /EEXIST/);
  });
});

describe("what had no answer", () => {
  /** The journal of a run that is over, with one call from the year 2020 that nobody ever answered. */
  async function asked(t: TestContext) {
    const cluster = await faultyCluster(t);
    const path = join(await temporary(t), "run-1.jsonl");
    kept(path).end();
    const [header] = (await readFile(path, "utf8")).split("\n");
    await writeFile(path, `${header}\n`);
    await note(path, { n: 1, ask: { run: "run-1", kind: "machine", name: "forklab-source" } }, { ended: true });
    return { cluster, path };
  }

  test("stays open however old it is, and is never called gone", SOON, async (t) => {
    const { cluster, path } = await asked(t);
    const plan = await planFor(readJournal(path), cluster.client);
    assert.deepEqual([plan.gone, plan.unseen.map(({ name }) => name)], [[], ["forklab-source"]]);
    const { closed, vouched } = await recovered(path, cluster);
    assert.deepEqual([closed, vouched], [false, 0]);
    assert.doesNotMatch(await readFile(path, "utf8"), /"gone"|"closed"|"vouched"/);
    assert.deepEqual(unfinishedIn(join(path, "..")).unfinished.map(({ header }) => header.run), ["run-1"]);
    // It comes after all, and is found.
    const { owner } = readJournal(path).header;
    const late = await cluster.client.network.create({ name: "forklab-late" });
    const machine = await cluster.client.machine.create({ name: "forklab-source", labels: { "forklab-run": "run-1", [OWNER_LABEL]: owner }, from: await cluster.client.image.oci(DEFAULT_IMAGE), cpus: 1, memory: 2 ** 30, command: ["node"], devices: [cluster.client.machine.device.net({ network: late })] } as never);
    assert.deepEqual((await planFor(readJournal(path), cluster.client)).remove.map(({ id }) => id), [machine.id]);
    const done = await recovered(path, cluster);
    assert.deepEqual([done.removed, done.closed], [[machine.id], true]);
  });

  test("is open again in a journal that calls it gone, or calls itself closed over it", async (t) => {
    const { path } = await asked(t);
    await note(path, { n: 1, gone: true }, { closed: true });
    const { entries } = readJournal(path);
    assert.deepEqual([entries.closed, entries.open().length], [false, 1]);
    assert.equal(unfinishedIn(join(path, "..")).unfinished.length, 1);
  });

  test("is closed on somebody's word only with what they know, and that is kept apart from what was seen", SOON, async (t) => {
    const { cluster, path } = await asked(t);
    for (const [notMade, why] of [
      ["long ago", /how you know that the cluster never made it/],
      ["  \n  ", /in one line/],
      ["the operator looked with password=hunter2-hunter2 and AKIAABCDEFGHIJKLMNOP", /holds what looks like/],
    ] as const) await assert.rejects(recovered(path, cluster, { notMade }), why);
    assert.equal(readJournal(path).entries.open().length, 1);
    const evidence = "the control node's log of 2 January has the call as refused, entry 4711";
    const { closed, vouched, removed } = await recovered(path, cluster, { notMade: evidence });
    assert.deepEqual([closed, vouched, removed], [true, 1, []]);
    const { entries } = readJournal(path);
    assert.deepEqual(entries.vouched().map(({ name, state }) => [name, state]), [["forklab-source", "vouched"]]);
    assert.ok((await readFile(path, "utf8")).includes(evidence));
    const found = unfinishedIn(join(path, ".."));
    assert.deepEqual([found.unfinished.length, found.vouched.length], [0, 1]);
    assert.match(formatUnfinished(found, null), /run-1 {2}closed, with 1 asked for without an answer and called never made on somebody's word/);
  });

  test("is the only thing that anybody's word is taken for", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    const path = join(await temporary(t), "run-1.jsonl");
    await runOn(cluster, { journal: kept(path) }).boot("source", DEFAULT_IMAGE, COMMAND);
    await ended(path);
    const before = await inventory(cluster.client);
    await assert.rejects(recovered(path, cluster, { notMade: "somebody looked, and there is nothing at all" }), /this plan has none of that/);
    assert.deepEqual(await inventory(cluster.client), before);
  });
});

describe("a thing that no list has", () => {
  /** A run with one machine, whose cluster then leaves out all of one kind. */
  async function unlisted(t: TestContext, method = "Machine.List") {
    const cluster = await faultyCluster(t);
    const path = join(await temporary(t), "run-1.jsonl");
    const journal = kept(path);
    const run = runOn(cluster, { journal });
    const machine = await run.boot("source", DEFAULT_IMAGE, COMMAND);
    cluster.faults.set(method, { how: "empty" });
    return { cluster, path, journal, run, machine };
  }

  test("is asked for by its id, and removed when it is there", SOON, async (t) => {
    for (const end of ["cleanup", "release"] as const) {
      const { cluster, run, machine, journal } = await unlisted(t);
      const { removed, left } = end === "cleanup" ? await run.cleanup() : await run.release("source");
      assert.ok(removed.includes(machine.id));
      assert.deepEqual(left, []);
      cluster.faults.clear();
      assert.deepEqual(await inventory(cluster.client), []);
      assert.deepEqual(journal.end(), []);
    }
  });

  test("is left, and its journal open, when that question has no answer or one from something else", SOON, async (t) => {
    for (const [how, why] of [["unheard", /whether it is gone is not known/], ["no-route", /whether it is gone is not known: there is nothing at this path/]] as const) {
      const { cluster, run, machine, path, journal } = await unlisted(t);
      cluster.faults.set("Machine.Get", { how });
      const { removed, left } = await run.cleanup();
      assert.ok(!removed.includes(machine.id));
      assert.match(left.find(({ id }) => id === machine.id)!.why, why);
      assert.deepEqual(journal.end().map(({ id }) => id).includes(machine.id), true);
      assert.equal(readJournal(path).entries.closed, false);
      // Neither is there a plan while it cannot be asked for.
      if (how === "unheard") continue;
      await ended(path);
      await assert.rejects(planFor(readJournal(path), cluster.client), /nothing at this path/);
    }
  });

  test("is left alone, and reported, when it has the labels of the run no more", SOON, async (t) => {
    const { cluster, run, machine, path } = await unlisted(t);
    await cluster.client.machine.update(machine, { labels: { theirs: "now" } });
    const { left } = await run.cleanup();
    assert.match(left.find(({ id }) => id === machine.id)!.why, /does not carry the labels of the run any more, so it was left alone/);
    assert.equal((await cluster.client.machine.get(machine)).phase, "running");
    await ended(path);
    const plan = await planFor(readJournal(path), cluster.client);
    assert.deepEqual([plan.remove.some(({ id }) => id === machine.id), plan.stays.map(({ id }) => id)], [false, [machine.id]]);
  });

  test("is not gone because its removal was answered", SOON, async (t) => {
    const { cluster, run, machine, journal } = await unlisted(t);
    const { client } = cluster;
    const pretends = new Proxy(client, { get: (from, key) => key !== "machine" ? Reflect.get(from, key, from) : new Proxy(from.machine, { get: (own, name) => {
      const value: unknown = Reflect.get(own, name, own);
      return name === "remove" ? async () => ({ disks: [] }) : typeof value === "function" ? value.bind(own) : value;
    } }) });
    const { left, removed } = await runOn({ ...cluster, client: pretends }, { journal }).cleanup();
    assert.ok(!removed.includes(machine.id));
    assert.match(left.find(({ id }) => id === machine.id)!.why, /still there after its removal, though the cluster does not list it/);
    cluster.faults.clear();
    assert.deepEqual((await run.cleanup()).left, []);
  });

  test("is in the evidence of a smoke test, which then has not passed", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    cluster.faults.set("Network.Get", { how: "no-route" });
    const body = await runSmoke({ connection: { client: cluster.client, apiSha256: SHA, build: "fake", live: false }, image: DEFAULT_IMAGE, runId: "smoke-1", emit: () => {}, waitMs: 700, retryMs: 300, execTimeoutMs: 1000 });
    const network = body.resources.find(({ type }) => type === "network")!;
    assert.match(body.cleanup.left.find(({ id }) => id === network.id)!.why, /whether this network is gone is not known/);
    assert.equal(outcomeOf({ schema: body.schema, checks: [], cleanup: body.cleanup, error: null }), "failed");
    assert.equal(body.outcome, "failed");
  });
});

describe("two that recover one run", () => {
  async function left(t: TestContext) {
    const cluster = await faultyCluster(t);
    const path = join(await temporary(t), "run-1.jsonl");
    await runOn(cluster, { journal: kept(path) }).boot("source", DEFAULT_IMAGE, COMMAND);
    await ended(path);
    return { cluster, path };
  }
  const holderOf = (path: string) => readJournal(path).entries.holder?.token ?? null;

  test("do not do so at once: the second is refused, and nothing is asked twice", SOON, async (t) => {
    const { cluster, path } = await left(t);
    cluster.faults.set("Machine.Stop", { how: "slow", ms: 400 });
    const [first, second] = await Promise.allSettled([recovered(path, cluster), new Promise((later) => setTimeout(later, 200)).then(() => recovered(path, cluster))]);
    assert.equal(first.status, "fulfilled");
    assert.ok(second.status === "rejected");
    assert.match(String(second.reason), /is being recovered already, or may be: its process, \d+, is still going\. Nothing was looked at or removed/);
    assert.deepEqual(["Machine.Stop", "Machine.Remove", "Network.Remove"].map((name) => cluster.calls.done.filter((each) => each === name).length), [1, 1, 1]);
    assert.deepEqual([holderOf(path), readJournal(path).entries.closed], [null, true]);
  });

  test("that claim it in one moment are told apart by the file, for everybody alike", async (t) => {
    const { path } = await left(t);
    await note(path, { claim: "one", after: null, by: DEAD }, { claim: "two", after: null, by: DEAD });
    assert.equal(holderOf(path), "one");
    // Who does not have it cannot give it back.
    await note(path, { released: "two" });
    assert.equal(holderOf(path), "one");
    await note(path, { claim: "three", after: "one", by: DEAD }, { claim: "four", after: "one", by: DEAD });
    assert.equal(holderOf(path), "three");
    await note(path, { released: "three" });
    assert.equal(holderOf(path), null);
  });

  test("a claim ends with its process, and one of another computer does not end by itself", SOON, async (t) => {
    const { cluster, path } = await left(t);
    await note(path, { claim: "elsewhere", after: null, by: { ...DEAD, host: "another.example" } });
    const before = await inventory(cluster.client);
    await assert.rejects(recovered(path, cluster), /is being recovered already, or may be: it was begun on another computer/);
    assert.deepEqual(await inventory(cluster.client), before);
    await note(path, { released: "elsewhere" }, { claim: "killed", after: null, by: DEAD });
    assert.deepEqual((await recovered(path, cluster)).closed, true);
  });

  test("a plan is made once more after the claim, and what has changed since is not removed", SOON, async (t) => {
    const { cluster, path } = await left(t);
    const digest = digestOfPlan(await planFor(readJournal(path), cluster.client));
    // Something with the label of the run comes, and the plan that was read did not say what becomes of it.
    await cluster.client.network.create({ name: "somebody-elses", labels: { "forklab-run": "run-1" } });
    const before = await inventory(cluster.client);
    await assert.rejects(carryOut({ path, client: cluster.client, apiSha256: SHA, digest }), (error) => error instanceof PlanChanged && /this is not the plan that was confirmed/.test(error.message));
    assert.deepEqual(await inventory(cluster.client), before);
    assert.ok(!cluster.calls.arrived.some((name) => /Stop|Remove/.test(name)));
    // And it is let go of, for whoever reads the new plan.
    assert.equal(holderOf(path), null);
  });
});

describe("a real cluster", () => {
  test("is asked for nothing without a journal in a file, whichever way a run begins", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    const { client } = cluster;
    const inMemory = [undefined, new Journal(), new Journal({ owner: "o".repeat(36), write: () => {} })];
    for (const journal of inMemory) {
      const options = { client, cluster: "real", runId: "run-1", image: DEFAULT_IMAGE, ...(journal === undefined ? {} : { journal }) } as const;
      for (const make of [() => new VirtaxRun(options), () => new VirtaxLab(options), () => new VirtaxProvider(options), () => new PristineDisk({ lab: options })]) {
        assert.throws(make, /no run on a cluster without a journal in a file/);
      }
      await assert.rejects(runSmoke({ connection: { client, apiSha256: SHA, build: "made-up", live: true }, image: DEFAULT_IMAGE, runId: "run-1", emit: () => {}, execTimeoutMs: 1000, ...(journal === undefined ? {} : { journal }) }), /no run on a cluster without a journal in a file/);
    }
    // Whoever does not say which it is has a real one.
    assert.throws(() => new VirtaxRun({ client, runId: "run-1" } as unknown as VirtaxRunOptions), /without a journal in a file/);
    // The SDK asks for the nodes by itself when it connects.
    assert.deepEqual(cluster.calls.arrived.filter((name) => name !== "Cluster.Nodes"), []);
    const journal = kept(join(await temporary(t), "run-1.jsonl"));
    const run = runOn(cluster, { cluster: "real", journal });
    await run.boot("source", DEFAULT_IMAGE, COMMAND);
    assert.deepEqual([(await run.cleanup()).left, journal.end()], [[], []]);
  });
});

describe("on the command line", () => {
  const KEY = "canary-key-that-must-not-show";
  async function commandLine(t: TestContext) {
    // Another build than the vendor's fake gives, since the command line takes that one for no cluster, and rightly so.
    const cluster = await faultyCluster(t, { handlers: { "Cluster.Version": () => ({ build: "made-up-for-a-test" }) } });
    const data = await temporary(t);
    const start = (...args: string[]): { child: ChildProcess; ended: Promise<{ code: number | null; output: string }>; said: (what: RegExp) => Promise<void> } => {
      const child = spawn(process.execPath, ["--import", anotherPort(cluster.fake.server.port), join(ROOT, "src/cli.ts"), ...args], {
        cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, VIRTAX_API: "127.0.0.1", VIRTAX_PLAINTEXT: "loopback", VIRTAX_API_KEY: KEY, REWIND_DATA: data },
      });
      t.after(() => child.kill("SIGKILL"));
      let output = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
      const said = async (what: RegExp) => {
        for (const until = Date.now() + 20_000; !what.test(output); await new Promise((later) => setTimeout(later, 20))) if (Date.now() > until || child.exitCode !== null) throw new Error(`it never said ${what}: ${output}`);
      };
      return { child, said, ended: new Promise((resolve) => child.on("close", (code) => resolve({ code, output }))) };
    };
    return { ...cluster, data, start, cli: async (...args: string[]) => await start(...args).ended };
  }

  test("a run that is killed while a machine is being made is refused while it runs, then planned, then removed on a word", SOON, async (t) => {
    const { client, faults, calls, data, start, cli } = await commandLine(t);
    assert.deepEqual(await cli("recover"), { code: 0, output: "Every run that made something on a cluster from here has seen it removed\n" });
    // Nobody else's business, and it has to be there afterwards.
    const other = await new VirtaxRun({ client, cluster: "vendor-fake", runId: "somebody-elses" }).boot("source", DEFAULT_IMAGE, COMMAND);
    faults.set("Machine.Create", { how: "late", ms: 4000 });
    const running = start("smoke", "--live");
    for (const until = Date.now() + 30_000; calls.arrived.filter((name) => name === "Machine.Create").length < 2 && Date.now() < until; ) await new Promise((later) => setTimeout(later, 20));
    const [file] = await readdir(join(data, "journals"));
    const run = file!.replace(".jsonl", "");

    const active = await cli("recover", run);
    assert.deepEqual([active.code, /may not be over: its process, \d+, is still going/.test(active.output)], [2, true], active.output);
    running.child.kill("SIGKILL");
    await running.ended;

    const list = await cli("recover");
    assert.equal(list.code, 4);
    assert.match(list.output, new RegExp(`^${run} {2}2 made and not seen removed, 1 asked for without an answer, on this cluster\n`));
    const early = await cli("recover", run);
    assert.equal(early.code, 4, early.output);
    assert.match(early.output, /disk {5}dsk_\w+ {2}forklab-source-boot/);
    const digest = /--confirm (\w+)/.exec(early.output)![1]!;

    // The machine comes after its run is gone. The plan that was read does not know it, and so it is not carried out.
    for (const until = Date.now() + 10_000; !calls.done.includes("Machine.Create") || calls.done.filter((name) => name === "Machine.Create").length < 2; ) {
      if (Date.now() > until) throw new Error("the late machine never came");
      await new Promise((later) => setTimeout(later, 50));
    }
    const before = await inventory(client);
    const stale = await cli("recover", run, "--confirm", digest);
    assert.equal(stale.code, 2, stale.output);
    assert.match(stale.output, /this is not the plan that was confirmed/);
    assert.deepEqual(await inventory(client), before);
    const now = /--confirm (\w+)/.exec(stale.output)![1]!;
    assert.notEqual(now, digest);

    const done = await cli("recover", run, "--confirm", now);
    assert.equal(done.code, 0, done.output);
    assert.match(done.output, /Removed {4}3 of 3\. .*by its id, has none such\nFinished/);
    assert.equal((await client.machine.get(other)).phase, "running");
    assert.equal((await inventory(client)).length, 3);
    assert.equal((await cli("recover")).code, 0);
    assert.equal((await cli("recover", run)).code, 2);
    for (const { output } of [list, early, stale, done]) assert.ok(!output.includes(KEY));
    assert.ok(!(await readFile(join(data, "journals", file!), "utf8")).includes(KEY));
  });

  test("a run that cannot see that something is gone ends with that, and two that recover it do so one after the other", SOON, async (t) => {
    const { client, faults, calls, data, start, cli } = await commandLine(t);
    // Every network is removed, and what answers when it is asked for knows nothing of networks.
    faults.set("Network.Get", { how: "no-route" });
    const smoke = await cli("smoke", "--live");
    assert.equal(smoke.code, 4, smoke.output);
    assert.match(smoke.output, /NOT REMOVED {2}net_\w+: whether this network is gone is not known/);
    assert.match(smoke.output, /NOT FINISHED {2}\d+ of what this run asked for may still be on the cluster/);
    assert.deepEqual(await inventory(client), []);
    const [file] = await readdir(join(data, "journals"));
    const run = file!.replace(".jsonl", "");
    // The run has said that it is over, so its process need not be asked for.
    assert.match((await cli("recover")).output, new RegExp(`^${run} {2}\\d made and not seen removed, 0 asked for without an answer, on this cluster\n`));
    assert.equal((await cli("recover", run)).code, 3);
    faults.clear();

    const plan = await cli("recover", run);
    assert.match(plan.output, /Gone already: the cluster was asked for each by its id, and has none such\n {2}network/);
    const digest = /--confirm (\w+)/.exec(plan.output)![1]!;
    faults.set("Network.List", { how: "slow", ms: 1500 });
    const both = await Promise.all([start("recover", run, "--confirm", digest).ended, start("recover", run, "--confirm", digest).ended]);
    assert.deepEqual(both.map(({ code }) => code).sort(), [0, 2], both.map(({ output }) => output).join("\n"));
    assert.match(both.find(({ code }) => code === 2)!.output, /is being recovered already|a moment before this one/);
    assert.ok(calls.arrived.includes("Network.Get"));
    assert.equal((await cli("recover")).code, 0);
  });

  test("what does not fit is refused before a cluster is asked", async (t) => {
    const { cli, calls, data } = await commandLine(t);
    await mkdir(join(data, "journals"), { mode: 0o700 });
    for (const [args, why] of [
      [["recover", "../elsewhere"], /there is no unfinished run/],
      [["recover", "a", "b"], /recover takes one run/],
      [["recover", "--confirm", "abc"], /goes with the run/],
      [["recover", "a", "--not-made", "somebody looked and there was nothing"], /--not-made goes with --confirm/],
      [["leftovers", "--confirm", "abc"], /--confirm belongs to recover/],
    ] as const) {
      const { code, output } = await cli(...args);
      assert.deepEqual([code, why.test(output)], [2, true], output);
    }
    assert.deepEqual(calls.arrived.filter((name) => name !== "Cluster.Nodes"), []);
  });
});
