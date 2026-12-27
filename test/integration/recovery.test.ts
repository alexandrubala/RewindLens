// What is left of runs that were killed, or that never learned whether something was made. The command line is the real one,
// and it talks over real gRPC to the vendor's in-memory control plane in this process, which outlives it as a cluster would.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFile, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { fileJournal, Journal, OWNER_LABEL } from "../../src/providers/virtax/journal.ts";
import { assertRecoverable, carryOut, digestOfPlan, planFor, readJournal, stillGoing, thisProcess, unfinishedIn } from "../../src/providers/virtax/recovery.ts";
import { VirtaxRun, type VirtaxRunOptions } from "../../src/providers/virtax/virtax-run.ts";
import { faultyCluster, type FaultyCluster } from "../support/faulty-cluster.ts";
import { ROOT, temporary } from "../support/index.ts";
import { inventory } from "../support/simulated-cluster.ts";

const COMMAND = ["node", "-e", ""];
const QUICK = { callMs: 250, waitMs: 700, retryMs: 300, teardownMs: 10_000, settleMs: 300 } as const;
const SOON = { timeout: 60_000 };
const SHA = "a".repeat(64);

const runOn = ({ client }: FaultyCluster, options: Partial<VirtaxRunOptions> = {}) => new VirtaxRun({ client, runId: "run-1", ...QUICK, ...options });
const kept = (path: string, run = "run-1") => fileJournal(path, { run, apiSha256: SHA, build: "made-up", process: thisProcess() });
/** As if the process of the journal were gone: no process has this number for long, and none began then. */
const ended = async (path: string) => {
  const [header, ...rest] = (await readFile(path, "utf8")).split("\n");
  const line = JSON.parse(header!);
  await writeFile(path, [JSON.stringify({ ...line, process: { ...line.process, startedAt: "long ago" } }), ...rest].join("\n"));
  return readJournal(path);
};

describe("a call without an answer", () => {
  test("is written down before it is made, for its owner alone to read", SOON, async (t) => {
    const cluster = await faultyCluster(t);
    const path = join(await temporary(t), "run-1.jsonl");
    const seen: string[] = [];
    // The server looks at the file at the moment the call arrives.
    const { readFileSync } = await import("node:fs");
    for (const method of ["Network.Create", "Disk.FromImage", "Machine.Create"]) cluster.faults.set(method, { how: "late", only: () => (seen.push(`${method} ${readFileSync(path, "utf8").trim().split("\n").at(-1)}`), false) });
    const run = runOn(cluster, { journal: kept(path) });
    const machine = await run.boot("source", DEFAULT_IMAGE, COMMAND);
    assert.equal(seen.length, 3);
    assert.match(seen[0]!, /^Network\.Create .*"ask":\{"run":"run-1","kind":"network","name":"forklab-net"\}/);
    assert.match(seen[1]!, /^Disk\.FromImage .*"kind":"disk","name":"forklab-source-boot"/);
    assert.match(seen[2]!, /^Machine\.Create .*"kind":"machine","name":"forklab-source"/);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const { header, entries } = readJournal(path);
    assert.deepEqual(entries.open().map(({ kind, state }) => `${kind} ${state}`), ["network made", "disk made", "machine made"]);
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
    assert.deepEqual((await run.cleanup()).left, []);
    assert.deepEqual(await inventory(cluster.client), []);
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
    const now = new Date();
    assert.match(stillGoing(mine, now)!, /is still going$/);
    assert.match(stillGoing({ ...mine, startedAt: null }, now)!, /or another one that has its number/);
    assert.equal(stillGoing({ ...mine, startedAt: "long ago" }, now), null);
    const elsewhere = { ...mine, host: "another.example" };
    assert.match(stillGoing(elsewhere, now)!, /on another computer, another\.example/);
    assert.equal(stillGoing(elsewhere, new Date(now.getTime() - 2 * 3_600_000)), null);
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
    const labelled = await client.network.create({ name: "forklab-net", labels: { "forklab-run": "run-1" } });
    const { owner } = readJournal(path).header;
    const unknown = await client.network.create({ name: "somebody-elses", labels: { "forklab-run": "run-1", [OWNER_LABEL]: owner } });
    return { cluster, path, machine, others: [labelled.id, unknown.id] as string[] };
  }

  test("a plan names what the journal knows, removes nothing, and only what it names is removed", SOON, async (t) => {
    const { cluster: { client }, path, machine, others } = await abandoned(t);
    const before = await inventory(client);
    const journal = await ended(path);
    const plan = await planFor(journal, client);
    assert.deepEqual(plan.remove.map(({ kind, name }) => `${kind} ${name}`), ["machine forklab-source", "point forklab-point", "disk forklab-source-boot", "network forklab-net"]);
    assert.ok(plan.remove.some(({ id }) => id === machine.id));
    const reasons = Object.fromEntries(plan.stays.map(({ id, why }) => [id, why]));
    assert.match(reasons[others[0]!]!, /does not carry the mark/);
    assert.match(reasons[others[1]!]!, /the journal does not know it/);
    assert.deepEqual(await inventory(client), before);
    assert.equal(digestOfPlan(await planFor(journal, client)), digestOfPlan(plan));

    const theirs = (await client.machine.list({ labels: { "forklab-run": "run-2" } })).map(({ id }) => id);
    const { removed, left, closed } = await carryOut(plan, journal, client);
    assert.deepEqual([removed.length, left, closed], [4, [], true]);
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
    assert.deepEqual(plan.unseen.map(({ name, settled }) => [name, settled]), [["forklab-late", false]]);
    // An hour later it is taken for one that will do nothing any more.
    assert.deepEqual((await planFor(torn, cluster.client, new Date(Date.now() + 2 * 3_600_000))).unseen.map(({ settled }) => settled), [true]);
    const { closed, left } = await carryOut(plan, torn, cluster.client);
    assert.deepEqual([closed, left], [false, []]);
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
    assert.deepEqual(unfinishedIn(join(directory, "nowhere")), { unfinished: [], unreadable: [] });
    assert.throws(() => kept(path), /EEXIST/);
  });
});

describe("on the command line", () => {
  const KEY = "canary-key-that-must-not-show";
  async function commandLine(t: TestContext) {
    // Another build than the vendor's fake gives, since the command line takes that one for no cluster, and rightly so.
    const cluster = await faultyCluster(t, { handlers: { "Cluster.Version": () => ({ build: "made-up-for-a-test" }) } });
    const data = await temporary(t);
    const dialing = `data:text/javascript,${encodeURIComponent(`
      import { dialWith } from ${JSON.stringify(pathToFileURL(join(ROOT, "node_modules/virtax/dist/internal/wire.js")).href)};
      dialWith({ resolve: async (name) => [name], port: ${cluster.fake.server.port} });
    `)}`;
    const start = (...args: string[]): { child: ChildProcess; ended: Promise<{ code: number | null; output: string }>; said: (what: RegExp) => Promise<void> } => {
      const child = spawn(process.execPath, ["--import", dialing, join(ROOT, "src/cli.ts"), ...args], {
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
    const other = await new VirtaxRun({ client, runId: "somebody-elses" }).boot("source", DEFAULT_IMAGE, COMMAND);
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
    assert.match(done.output, /Removed {4}3 of 3\nFinished/);
    assert.equal((await client.machine.get(other)).phase, "running");
    assert.equal((await inventory(client)).length, 3);
    assert.equal((await cli("recover")).code, 0);
    assert.equal((await cli("recover", run)).code, 2);
    for (const { output } of [list, early, stale, done]) assert.ok(!output.includes(KEY));
    assert.ok(!(await readFile(join(data, "journals", file!), "utf8")).includes(KEY));
  });

  test("what does not fit is refused before a cluster is asked", async (t) => {
    const { cli, calls, data } = await commandLine(t);
    await mkdir(join(data, "journals"), { mode: 0o700 });
    for (const [args, why] of [
      [["recover", "../elsewhere"], /there is no unfinished run/],
      [["recover", "a", "b"], /recover takes one run/],
      [["recover", "--confirm", "abc"], /goes with the run/],
      [["leftovers", "--confirm", "abc"], /--confirm belongs to recover/],
    ] as const) {
      const { code, output } = await cli(...args);
      assert.deepEqual([code, why.test(output)], [2, true], output);
    }
    assert.deepEqual(calls.arrived.filter((name) => name !== "Cluster.Nodes"), []);
  });
});
