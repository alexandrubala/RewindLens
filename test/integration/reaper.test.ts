// SIMULATED. What removes by itself, if it is told to, and all that it has to be shown before. The cluster is the vendor's in-memory
// control plane. A run is "killed" here by a line in its journal that names a process which is gone, but for the last test, where one is.
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { fileJournal } from "../../src/providers/virtax/journal.ts";
import { AlreadyReaping, formatReaped, isClean, LONGEST_MS, pauseAfter, reap, Turns, type Reaped, type ReapOptions } from "../../src/providers/virtax/reaper.ts";
import { claim, readJournal, release, thisMachine, thisProcess } from "../../src/providers/virtax/recovery.ts";
import { VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { commandLine, KEY } from "../support/command-line.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";
import { temporary } from "../support/index.ts";
import { note, rewritten } from "../support/journals.ts";
import { inventory } from "../support/simulated-cluster.ts";

const COMMAND = ["node", "-e", "0"];
const QUICK = { callMs: 250, waitMs: 700, retryMs: 300, teardownMs: 10_000, settleMs: 300 } as const;
const SOON = { timeout: 60_000 };
const SHA = "a".repeat(64);
const CHANGES = /Create|FromImage|Remove|Stop|Capture|Copy|Update|Start|Egress|Grow|Pin/;

async function cluster(t: TestContext) {
  const { client, ...rest } = await faultyCluster(t);
  const directory = await temporary(t);
  let clock = Date.now();
  const pathOf = (run: string) => join(directory, `${run}.jsonl`);
  const opened: Turns[] = [];
  const turnsAt = (name = "reaper.db") => (opened.push(new Turns(join(directory, name), () => clock)), opened.at(-1)!);
  t.after(() => opened.forEach((each) => each.close()));
  const turns = turnsAt();
  const begin = (id: string, more: object = {}) => new VirtaxRun({ client, cluster: "vendor-fake", runId: id, ...QUICK, ...more, journal: fileJournal(pathOf(id), { run: id, apiSha256: SHA, build: "made-up", process: thisProcess() }) });
  const processOf = async (run: string, change: object) => await rewritten(pathOf(run), ([header, ...lines]) => [{ ...header, process: { ...header!["process"], ...change } }, ...lines]);
  /** A run whose process is gone, and whose machine, disk and network are not. */
  const killed = async (id: string, more: object = {}) => {
    const run = begin(id, more);
    const source = await run.boot("source", DEFAULT_IMAGE, COMMAND);
    await processOf(id, { startedAt: "long ago" });
    return { run, source };
  };
  const once = async (more: Partial<ReapOptions> = {}) =>
    await reap({ open: async () => ({ client, close: async () => {} }), journals: directory, apiSha256: SHA, turns, holder: "one", settleMs: 300, waitMs: 2000, callMs: 400, retryMs: 0, attemptMs: 10_000, now: () => clock, ...more });
  const fates = ({ runs }: Reaped) => Object.fromEntries(runs.map(({ run, fate }) => [run, fate]));
  return { ...rest, client, directory, pathOf, turns, turnsAt, begin, killed, processOf, once, fates, later: (ms: number) => void (clock += ms) };
}

describe("what removes by itself", () => {
  test("nothing is left, for comparison: it asks for lists alone, and has nothing to say", SOON, async (t) => {
    const { client, calls, begin, once, pathOf } = await cluster(t);
    const run = begin("over");
    await run.boot("source", DEFAULT_IMAGE, COMMAND);
    await run.cleanup();
    await note(pathOf("over"), { closed: true });
    const before = calls.arrived.length;
    const looked = await once({ remove: true });
    assert.deepEqual(calls.arrived.slice(before).filter((name) => !name.endsWith(".List")), []);
    assert.deepEqual([looked.runs, looked.going, await inventory(client)], [[], 0, []]);
    assert.equal(isClean(looked), true);
  });

  test("unless it is told to remove, it says what would go, and changes neither the cluster nor a journal", SOON, async (t) => {
    const { client, calls, killed, once, fates, pathOf } = await cluster(t);
    await killed("killed");
    const [before, text, from] = [await inventory(client), await readFile(pathOf("killed"), "utf8"), calls.arrived.length];
    const looked = await once();
    assert.deepEqual([fates(looked), looked.runs[0]!.plan!.remove.length, isClean(looked)], [{ killed: "would-be-removed" }, 3, false]);
    assert.deepEqual([await inventory(client), await readFile(pathOf("killed"), "utf8"), calls.arrived.slice(from).filter((name) => CHANGES.test(name))], [before, text, []]);
    assert.match(formatReaped(looked), /killed {2}WOULD GO[^]*machine {2}mch_\w+ {2}forklab-source[^]*Nothing was removed\. To let this remove/);
  });

  test("told to, it removes what a killed run left and nothing else, and its journal is closed", SOON, async (t) => {
    const { client, begin, killed, once, fates, pathOf } = await cluster(t);
    const going = await begin("going").boot("source", DEFAULT_IMAGE, COMMAND);
    const { run } = await killed("killed");
    const { "forklab-owner": _mark, ...unmarked } = run.labels;
    const others = [
      await client.network.create({ name: "nobody's" }),
      await client.network.create({ name: "elsewhere", labels: { "forklab-run": "elsewhere" } }),
      await client.network.create({ name: "forklab-source-net", labels: unmarked }),
      await client.network.create({ name: "copied", labels: run.labels }),
    ].map(({ id }) => id as string);
    const theirs = (await inventory(client)).filter((id) => others.includes(id));
    const mine = new Set((await once()).runs[0]!.plan!.remove.map(({ id }) => id));
    const kept = (await inventory(client)).filter((id) => !mine.has(id));
    const looked = await once({ remove: true });
    assert.deepEqual([[...looked.runs[0]!.removed].sort(), await inventory(client)], [[...mine].sort(), kept]);
    assert.ok(theirs.every((id) => kept.includes(id)) && kept.includes(going.id) && mine.size === 3);
    // What nobody can tell keeps it from being called finished, though its journal is closed.
    assert.deepEqual([fates(looked), looked.strange, readJournal(pathOf("killed")).entries.closed, isClean(looked)], [{ killed: "for-somebody" }, 3, true, false]);
  });

  for (const [what, spoil, why] of [
    ["its process is going", async ({ processOf }) => await processOf("run", { startedAt: thisProcess().startedAt }), null],
    ["it has said that it is over, and its process is going", async ({ processOf, pathOf }) => (await processOf("run", { startedAt: thisProcess().startedAt }), await note(pathOf("run"), { ended: true })), /is still going/],
    ["it was begun on another computer", async ({ processOf }) => await processOf("run", { host: "another.example" }), null],
    ["it was begun on another computer of the same name", async ({ processOf }) => await processOf("run", { machine: "0".repeat(64) }), null],
    ["it has ended on another computer of the same name", async ({ processOf, pathOf }) => (await processOf("run", { machine: "0".repeat(64) }), await note(pathOf("run"), { ended: true })), /begun on another computer/],
    ["its journal does not say on which computer it was begun", async ({ processOf }) => await processOf("run", { machine: null }), /does not say on which computer/],
    ["it was handed over", async ({ pathOf }) => await note(pathOf("run"), { handed: "two.example" }), null],
    ["its journal is of the earlier kind", async ({ pathOf }) => {
      const lines = (await readFile(pathOf("run"), "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
      await writeFile(pathOf("run"), lines.map(({ prev: _prev, ...line }) => `${JSON.stringify("journal" in line ? { ...line, journal: "forklab.journal/1" } : line)}\n`).join(""));
    }, /of the earlier kind/],
  ] as [string, (on: Awaited<ReturnType<typeof cluster>>) => Promise<unknown>, RegExp | null][]) {
    test(`it leaves a run alone when ${what}, however long ago it was to be over`, { ...SOON, skip: thisMachine() === null ? "this system has no number of its own" : false }, async (t) => {
      const on = await cluster(t);
      await on.killed("run", { expires: "2020-01-01T00:00:00.000Z" });
      await spoil(on);
      const [before, text] = [await inventory(on.client), await readFile(on.pathOf("run"), "utf8")];
      const looked = await on.once({ remove: true });
      assert.deepEqual([await inventory(on.client), await readFile(on.pathOf("run"), "utf8")], [before, text]);
      assert.deepEqual([looked.overdue.length, isClean(looked)], [3, false]);
      if (why === null) assert.deepEqual([looked.runs, looked.going], [[], 1]);
      else assert.ok(looked.runs[0]!.fate === "for-somebody" && why.test(looked.runs[0]!.why!), looked.runs[0]!.why!);
      assert.equal(on.calls.arrived.some((name) => /Remove|Stop/.test(name)), false);
    });
  }

  test("a journal with a line lost, changed or put in is no ground to remove anything, and nothing is called clean", SOON, async (t) => {
    const { client, killed, once, pathOf } = await cluster(t);
    await killed("run");
    const before = await inventory(client);
    const lines = (await readFile(pathOf("run"), "utf8")).trimEnd().split("\n");
    for (const damaged of [lines.toSpliced(-2, 1), lines.with(-2, lines.at(-2)!.replace(/"at":"\d/, '"at":"1')), lines.toSpliced(-2, 0, lines.at(-2)!)]) {
      await writeFile(pathOf("run"), `${damaged.join("\n")}\n`);
      const looked = await once({ remove: true });
      assert.deepEqual([looked.runs, looked.unreadable.length, looked.strange, isClean(looked), await inventory(client)], [[], 1, 3, false, before]);
    }
    // Cut off in the middle of its last line, as by a power cut. What that line said was not relied on, and the rest is whole.
    await writeFile(pathOf("run"), `${lines.join("\n")}\n{"prev":"`);
    assert.deepEqual([(await once({ remove: true })).runs[0]!.fate, await inventory(client)], ["finished", []]);
  });
});

describe("a cluster that does not answer", () => {
  test("is asked less and less, also by whoever starts anew, and nothing is called gone meanwhile", SOON, async (t) => {
    const { client, faults, calls, killed, once, turnsAt, later, pathOf } = await cluster(t);
    await killed("run");
    const [before, text] = [await inventory(client), await readFile(pathOf("run"), "utf8")];
    for (const kind of ["Machine", "Point", "Disk", "Network"]) faults.set(`${kind}.List`, { how: "unheard" });
    for (let look = 1; look <= 3; look++) {
      const { unknown, runs } = await once({ remove: true });
      assert.ok(unknown !== null && runs.length === 0 && (unknown.restUntil !== null) === (look === 3), `look ${look}`);
    }
    const asked = calls.arrived.length;
    // Another process, with nothing but the file.
    const resting = await once({ remove: true, turns: turnsAt() });
    assert.match(resting.unknown!.why, /was not asked, since it gave no answer before/);
    assert.deepEqual([calls.arrived.length, isClean(resting)], [asked, false]);
    later(pauseAfter(1) + 1);
    const again = await once({ remove: true, turns: turnsAt() });
    assert.ok(calls.arrived.length > asked);
    assert.equal(Date.parse(again.unknown!.restUntil!) - Date.parse(again.at) >= pauseAfter(2) - 5000, true, "it does not rest longer");
    faults.clear();
    assert.deepEqual([await inventory(client), await readFile(pathOf("run"), "utf8")], [before, text]);
    later(LONGEST_MS);
    const looked = await once({ remove: true, turns: turnsAt() });
    assert.deepEqual([looked.runs[0]!.fate, isClean(looked), await inventory(client)], ["finished", true, []]);
  });

  test("a removal that fails has its turn again later, after a restart too, and what had no answer stays open until it is seen", SOON, async (t) => {
    const { client, faults, killed, once, turnsAt, fates, later, pathOf } = await cluster(t);
    await killed("run");
    faults.set("Disk.Remove", { how: "no-route" });
    const failed = await once({ remove: true });
    assert.deepEqual([fates(failed), failed.runs[0]!.left.length, isClean(failed)], [{ run: "not-finished" }, 1, false]);
    assert.equal(readJournal(pathOf("run")).entries.open().length, 1);
    faults.clear();
    const early = await once({ remove: true, turns: turnsAt() });
    assert.deepEqual([fates(early), isClean(early), (await inventory(client)).length], [{ run: "later" }, false, 1]);
    later(pauseAfter(1) + 1);
    assert.deepEqual([fates(await once({ remove: true, turns: turnsAt() })), await inventory(client)], [{ run: "finished" }, []]);
  });

  test("an intent without an answer is looked for once an hour, is never given up, and its thing goes when it comes", SOON, async (t) => {
    const { client, faults, begin, processOf, once, fates, later, pathOf } = await cluster(t);
    const run = begin("run");
    faults.set("Network.Create", { how: "unheard" });
    await assert.rejects(run.boot("source", DEFAULT_IMAGE, COMMAND));
    await processOf("run", { startedAt: "long ago" });
    faults.clear();
    for (let day = 0; day < 3; day++) {
      const looked = await once({ remove: true });
      assert.deepEqual([fates(looked), isClean(looked), looked.runs[0]!.plan!.unseen.length], [{ run: "still-awaited" }, false, 1]);
      assert.deepEqual(fates(await once({ remove: true })), { run: "later" });
      later(24 * LONGEST_MS);
    }
    assert.deepEqual(await inventory(client), []);
    await client.network.create({ name: "forklab-source-net", labels: run.labels });
    assert.deepEqual([fates(await once({ remove: true })), await inventory(client), readJournal(pathOf("run")).entries.closed], [{ run: "finished" }, [], true]);
    // And one that comes when all is closed.
    await client.network.create({ name: "forklab-source-net", labels: run.labels });
    const strange = await once({ remove: true });
    assert.deepEqual([fates(strange), strange.strange, isClean(strange)], [{ run: "for-somebody" }, 1, false]);
  });
});

describe("two at once, and what changes under its hands", () => {
  test("one holds the lease, and without one the journal is claimed by one alone", SOON, async (t) => {
    const { client, faults, killed, once, turnsAt, fates } = await cluster(t);
    await killed("run");
    faults.set("Disk.List", { how: "slow", ms: 150 });
    const [one, two] = await Promise.allSettled([once({ remove: true }), once({ remove: true, turns: turnsAt(), holder: "two" })]);
    assert.ok(one.status === "fulfilled" && two.status === "rejected" && two.reason instanceof AlreadyReaping);
    assert.deepEqual([fates(one.value), await inventory(client)], [{ run: "finished" }, []]);

    // With a file of its own each, as if somebody had lost one. The journals are the same.
    await killed("other");
    const both = await Promise.all([once({ remove: true }), once({ remove: true, turns: turnsAt("other.db"), holder: "two" })]);
    assert.ok(both.some((each) => fates(each)["other"] === "finished"));
    assert.ok(both.every((each) => ["finished", "not-finished", undefined].includes(fates(each)["other"])));
    assert.equal(both.flatMap(({ runs }) => runs.flatMap(({ removed }) => removed)).length, 3, "something was removed twice");
    assert.deepEqual(await inventory(client), []);
  });

  test("a run that somebody is recovering is left to them", SOON, async (t) => {
    const { client, killed, once, fates, later, pathOf } = await cluster(t);
    await killed("run");
    const token = claim(pathOf("run"));
    const looked = await once({ remove: true });
    assert.match(looked.runs[0]!.why!, /is being recovered already/);
    assert.equal((await inventory(client)).length, 3);
    release(pathOf("run"), token);
    later(LONGEST_MS);
    assert.deepEqual(fates(await once({ remove: true })), { run: "finished" });
  });

  test("a plan that is another one a moment later is not carried out", SOON, async (t) => {
    const { client, fake, faults, killed, once, fates } = await cluster(t);
    const { source } = await killed("run");
    // Somebody takes the machine for themselves, between the plan and its removal: the third list is that of the second plan.
    let lists = 0;
    faults.set("Machine.List", { how: "slow", only: () => (++lists === 3 && (fake.state["machines"].get(source.id).labels = { theirs: "now" }), false) });
    const looked = await once({ remove: true });
    assert.deepEqual([fates(looked), (await inventory(client)).length], [{ run: "not-finished" }, 3]);
    assert.match(looked.runs[0]!.why!, /this is not the plan that was confirmed/);
  });

  test("whoever has lost the lease removes nothing", SOON, async (t) => {
    const { client, faults, killed, turnsAt, once, later } = await cluster(t);
    await killed("run");
    let lists = 0;
    const other = turnsAt();
    faults.set("Network.List", { how: "slow", only: () => {
      if (++lists === 3) {
        later(24 * LONGEST_MS);
        assert.ok(other.leases.take(`reap ${SHA}`, "two", 1000) !== null);
      }
      return false;
    } });
    await assert.rejects(once({ remove: true }), /is not held any more/);
    assert.equal((await inventory(client)).length, 3);
  });

  test("so many runs in one look and no more, and whoever has waited longest is first", SOON, async (t) => {
    const { client, killed, once, fates } = await cluster(t);
    for (const id of ["a", "b", "c"]) await killed(id);
    assert.deepEqual(fates(await once({ remove: true, most: 1 })), { a: "finished", b: "later", c: "later" });
    assert.equal((await inventory(client)).length, 6);
    assert.deepEqual(fates(await once({ remove: true, most: 2 })), { b: "finished", c: "finished" });
  });
});

test("on the command line: a run ends with kill -9, and what it left goes without it", { timeout: 90_000 }, async (t) => {
  const { client, faults, calls, data, start, cli } = await commandLine(t);
  const other = await new VirtaxRun({ client, cluster: "vendor-fake", runId: "somebody-elses" }).boot("source", DEFAULT_IMAGE, COMMAND);
  const before = await inventory(client);
  faults.set("Machine.Create", { how: "slow", ms: 6000 });
  const running = start("smoke", "--live");
  for (const until = Date.now() + 30_000; calls.arrived.filter((name) => name === "Machine.Create").length < 2 && Date.now() < until; ) await new Promise((later) => setTimeout(later, 20));
  const [file] = await readdir(join(data, "journals"));
  const run = file!.replace(".jsonl", "");
  const early = await cli("reap", "--remove");
  assert.deepEqual([early.code, /1 run is going on, or may be/.test(early.output)], [4, true], early.output);
  running.child.kill("SIGKILL");
  await running.ended;
  faults.clear();

  const looked = await cli("reap");
  assert.equal(looked.code, 4, looked.output);
  assert.match(looked.output, new RegExp(`${run} {2}WOULD GO`));
  assert.ok((await inventory(client)).length > before.length);
  for (const until = Date.now() + 10_000; calls.done.filter((name) => name === "Machine.Create").length < 2 && Date.now() < until; ) await new Promise((later) => setTimeout(later, 50));
  const done = await cli("reap", "--remove", "--every", "10", "--times", "1");
  assert.match(done.output, new RegExp(`${run} {2}FINISHED`), done.output);
  assert.deepEqual([await inventory(client), (await client.machine.get(other)).phase], [before, "running"]);
  // The other one's things are still there with a label, and this computer has no journal of them.
  assert.equal(done.code, 4, done.output);
  assert.equal((await cli("recover")).code, 0);
  for (const [args, why] of [
    [["reap", "--times", "2"], /--times goes with --every/],
    [["reap", "--most", "0"], /--most takes a whole number/],
    [["reap", run], /reap takes options alone/],
    [["reconcile", "--remove"], /--remove belongs to reap/],
  ] as [string[], RegExp][]) {
    const { code, output } = await cli(...args);
    assert.deepEqual([code, why.test(output)], [2, true], output);
  }
  for (const { output } of [early, looked, done]) assert.ok(!output.includes(KEY));
});
