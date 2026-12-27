// SIMULATED. A second copy of every journal, in a place that somebody has named: it is written before anything is asked for, or nothing is,
// and it tells what the first has lost. Both places are on one disk here. That they look like two is made up, where a test needs it.
import assert from "node:assert/strict";
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { fsyncSync, ftruncateSync as ftruncate } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { apiSha256Of, DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { bringUp, copiesIn, fromCopy, heldAgainst } from "../../src/providers/virtax/copies.ts";
import { fileJournal, type Copies } from "../../src/providers/virtax/journal.ts";
import { isClean, reap, Turns } from "../../src/providers/virtax/reaper.ts";
import { append, readJournal, thisMachine, thisProcess, unfinishedIn } from "../../src/providers/virtax/recovery.ts";
import { VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { anotherDevice } from "../support/another-device.ts";
import { commandLine } from "../support/command-line.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";
import { temporary } from "../support/index.ts";
import { note, rewritten } from "../support/journals.ts";
import { inventory } from "../support/simulated-cluster.ts";

const COMMAND = ["node", "-e", "0"];
const QUICK = { callMs: 250, waitMs: 700, retryMs: 300, teardownMs: 10_000, settleMs: 300 } as const;
const SOON = { timeout: 60_000 };
const SHA = "a".repeat(64);

async function places(t: TestContext, sync: Copies["sync"] = fsyncSync) {
  const [journals, second] = [await temporary(t), await temporary(t)];
  const copies = copiesIn(second, journals, { deviceOf: (path) => (path === second ? 2 : 1), sync });
  const [path, copy] = [join(journals, "run.jsonl"), join(second, "run.jsonl")];
  const begin = (to: Copies | null = copies) => fileJournal(path, { run: "run", apiSha256: SHA, build: "made-up", process: thisProcess() }, to);
  return { journals, second, copies, path, copy, begin };
}

/** A run on the vendor's fake whose process is gone, with a journal in both places. */
async function killed(t: TestContext) {
  const cluster = await faultyCluster(t);
  const at = await places(t);
  const run = new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", runId: "run", ...QUICK, journal: at.begin() });
  await run.boot("source", DEFAULT_IMAGE, COMMAND);
  const both = async (change: (lines: Record<string, any>[]) => object[]) => void (await rewritten(at.path, change), await rewritten(at.copy, change));
  await both(([header, ...rest]) => [{ ...header, process: { ...header!["process"], startedAt: "long ago" } }, ...rest]);
  const turns = new Turns(join(at.journals, "..", `${at.journals.split("/").at(-1)}.db`));
  t.after(async () => (turns.close(), await rm(`${at.journals}.db`, { force: true })));
  const once = async (copies: Copies | null = at.copies) =>
    await reap({ open: async () => ({ client: cluster.client, close: async () => {} }), journals: at.journals, copies, apiSha256: SHA, turns, holder: "one", remove: true, settleMs: 300, waitMs: 2000, callMs: 400, retryMs: 0, attemptMs: 10_000 });
  return { ...cluster, ...at, run, both, once };
}
const linesOf = async (path: string) => (await readFile(path, "utf8")).trimEnd().split("\n");

describe("a journal in two places", () => {
  test("both have all of it, and each intent before the cluster is asked", SOON, async (t) => {
    const { client, calls, faults } = await faultyCluster(t);
    const { path, copy, begin } = await places(t);
    const seen: boolean[] = [];
    const journal = begin();
    for (const kind of ["Network", "Disk", "Machine"]) {
      const { readFileSync } = await import("node:fs");
      faults.set(`${kind}.Create`, { how: "slow", only: () => (seen.push([path, copy].every((each) => JSON.parse(readFileSync(each, "utf8").trimEnd().split("\n").at(-1)!).ask?.kind === kind.toLowerCase())), false) });
    }
    const run = new VirtaxRun({ client, cluster: "vendor-fake", runId: "run", ...QUICK, journal });
    await run.boot("source", DEFAULT_IMAGE, COMMAND);
    assert.ok(seen.length >= 2 && seen.every(Boolean), JSON.stringify(seen));
    await run.cleanup();
    assert.deepEqual(journal.end(), []);
    assert.deepEqual([await readFile(copy, "utf8"), (await stat(copy)).mode & 0o777], [await readFile(path, "utf8"), 0o600]);
    assert.equal(readJournal(copy).header.copied, true);
    assert.ok(calls.arrived.includes("Machine.Create"));
  });

  test("without one, for comparison: one file, as before, and nothing in it speaks of another", SOON, async (t) => {
    const { second, path, begin } = await places(t);
    begin(null).end();
    assert.deepEqual([await readdir(second), "copied" in readJournal(path).header], [[], false]);
  });

  for (const [what, spoil] of [
    ["says that it could not keep it", () => { throw Object.assign(new Error("made up: no room"), { code: "ENOSPC" }); }],
    ["does not have what was written", (file: number) => void ftruncate(file)],
  ] as [string, (file: number) => void][]) {
    test(`if the second place ${what}, nothing is asked for, and the first does not wait for it`, SOON, async (t) => {
      const { client, calls } = await faultyCluster(t);
      let writes = 0;
      const { path, begin } = await places(t, (file) => void (++writes > 1 ? spoil(file) : fsyncSync(file)));
      const journal = begin();
      const run = new VirtaxRun({ client, cluster: "vendor-fake", runId: "run", ...QUICK, journal });
      await assert.rejects(run.boot("source", DEFAULT_IMAGE, COMMAND), /journal/);
      await assert.rejects(run.boot("another", DEFAULT_IMAGE, COMMAND), /journal/);
      await run.cleanup();
      assert.deepEqual([calls.arrived.filter((name) => /Create|FromImage|Copy/.test(name)), await inventory(client)], [[], []]);
      assert.deepEqual(readJournal(path).entries.open(), []);
      assert.match(journal.problem()!, /second copy/);
      journal.end();
    });
  }

  test("if the second place is not there when a run begins, there is no run, and no half of a journal", SOON, async (t) => {
    const { journals, second, begin } = await places(t);
    await rm(second, { recursive: true });
    assert.throws(() => begin(), { code: "ENOENT" });
    assert.deepEqual(await readdir(journals), []);
  });

  test("a place is refused that is on the same device, not whole, not there, a link, a file, or open to others", SOON, async (t) => {
    const { journals, second } = await places(t);
    const [file, link, open] = [join(second, "file"), join(second, "link"), join(second, "open")];
    await writeFile(file, "");
    await symlink(second, link);
    await mkdir(open);
    await chmod(open, 0o755);
    const apart = { deviceOf: (path: string) => (path === journals ? 1 : 2) };
    for (const [directory, why, on] of [
      [second, /on the same device as the first/, {}], [journals, /on the same device/, apart], ["copies", /a whole path/, apart], [join(second, "none"), /cannot be looked at \(ENOENT\)/, apart],
      [link, /no directory/, apart], [file, /no directory/, apart], [open, /not for you alone/, apart],
    ] as [string, RegExp, object][]) assert.throws(() => copiesIn(directory, journals, on), (error: Error) => why.test(error.message) && /Nothing was asked of a cluster/.test(error.message), String(why));
    assert.equal(copiesIn(second, journals, apart).directory, second);
  });
});

describe("a journal that has lost something", () => {
  test("lines lost from its end are noticed by the copy alone, and then nothing is removed or called finished", SOON, async (t) => {
    const { client, path, copies, once, journals } = await killed(t);
    const [before, lines] = [await inventory(client), await linesOf(path)];
    await writeFile(path, `${lines.slice(0, 2).join("\n")}\n`);
    // A limit, and why there is a copy: by itself the journal is whole.
    assert.equal(readJournal(path).entries.all().length, 1);
    const looked = await once();
    assert.deepEqual([looked.runs, looked.unreadable.length, isClean(looked), await inventory(client)], [[], 1, false, before]);
    assert.match(looked.unreadable[0]!.why, new RegExp(`it has lost its last ${lines.length - 2} lines, which its copy has.*recover run --from-copy`));
    // Nor is it gone by when nobody says where the copy is.
    const without = await once(null);
    assert.deepEqual([without.runs[0]!.fate, await inventory(client)], ["for-somebody", before]);
    assert.match(without.runs[0]!.why!, /REWIND_JOURNAL_COPY does not say where/);

    assert.deepEqual(fromCopy("run", journals, copies), { path, added: lines.length - 2, aside: null });
    assert.deepEqual(await linesOf(path), lines);
    const done = await once();
    assert.deepEqual([done.runs[0]!.fate, isClean(done), await inventory(client)], ["finished", true, []]);
    assert.deepEqual(readJournal(path).entries.closed, true);
  });

  test("a journal that is gone or damaged is named, comes back whole, and what was there is kept", SOON, async (t) => {
    const { client, path, copies, once, journals } = await killed(t);
    const lines = await linesOf(path);
    for (const [spoil, kept] of [[async () => await rm(path), null], [async () => await writeFile(path, "{}\n"), "{}\n"], [async () => await writeFile(path, `${lines.toSpliced(2, 1).join("\n")}\n`), `${lines.toSpliced(2, 1).join("\n")}\n`]] as const) {
      await spoil();
      const looked = await once();
      assert.deepEqual([looked.runs, looked.unreadable.length, isClean(looked), (await inventory(client)).length], [[], 1, false, 3]);
      const { added, aside } = fromCopy("run", journals, copies);
      assert.deepEqual([added, await linesOf(path)], [lines.length, lines]);
      if (kept === null) assert.equal(aside, null);
      else assert.equal(await readFile(aside!, "utf8"), kept);
    }
    assert.equal((await once()).runs[0]!.fate, "finished");
  });

  test("two that say different things are both not gone by, and neither is written over", SOON, async (t) => {
    const { client, path, copy, copies, once, journals } = await killed(t);
    await rewritten(copy, (lines) => lines.map((line, at) => (at === 1 ? { ...line, at: "2020-01-01T00:00:00.000Z" } : line)));
    const [one, other] = [await readFile(path, "utf8"), await readFile(copy, "utf8")];
    const looked = await once();
    assert.match(looked.unreadable[0]!.why, /say different things/);
    assert.throws(() => fromCopy("run", journals, copies), /different things.*Nothing was changed/);
    assert.match(bringUp(path, copies)!, /do not agree/);
    assert.deepEqual([await readFile(path, "utf8"), await readFile(copy, "utf8"), (await inventory(client)).length], [one, other, 3]);
  });

  test("a copy that is behind or damaged hides nothing, and is brought up after a removal", SOON, async (t) => {
    const { client, path, copy, copies, once, journals } = await killed(t);
    const lines = await linesOf(copy);
    await writeFile(copy, "{}\n");
    const damaged = await once();
    assert.deepEqual([damaged.runs[0]!.fate, damaged.unreadable.map(({ name }) => name), (await inventory(client)).length], ["for-somebody", ["the copy of run.jsonl"], 3]);
    await writeFile(copy, `${lines.slice(0, -1).join("\n")}\n`);
    assert.equal(unfinishedIn(journals, heldAgainst(journals, copies)).unfinished.length, 1);
    const done = await once();
    assert.deepEqual([done.runs[0]!.fate, done.unreadable], ["finished", []]);
    assert.ok(readJournal(copy).entries.closed);
    assert.deepEqual((await linesOf(copy)), (await linesOf(path)).slice(0, (await linesOf(copy)).length));
  });

  test("whoever has only the copy does not have the run: not while its process may go, not on another computer, not once it is handed over", { ...SOON, skip: thisMachine() === null ? "this system has no number of its own" : false }, async (t) => {
    const { copy, path, copies, journals } = await killed(t);
    await rm(path);
    const text = await readFile(copy, "utf8");
    const processOf = async (change: object) => await rewritten(copy, ([header, ...rest]) => [{ ...header, process: { ...header!["process"], ...change } }, ...rest]);
    for (const [spoil, why] of [
      [async () => await processOf({ startedAt: thisProcess().startedAt }), /is still going/],
      [async () => await processOf({ machine: "0".repeat(64) }), /begun on another computer/],
      [async () => await processOf({ host: "another.example" }), /another computer/],
      [async () => await processOf({ machine: null }), /does not say on which computer/],
      [async () => await note(copy, { handed: `not-${hostname()}` }), /handed over/],
      [async () => await writeFile(copy, text.replace("made-up", "changed")), /cannot be read/],
      [async () => await rm(copy), /there is none/],
    ] as [() => Promise<unknown>, RegExp][]) {
      await spoil();
      assert.throws(() => fromCopy("run", journals, copies), (error: Error) => why.test(error.message) && /Nothing was changed$/.test(error.message), String(why));
      assert.deepEqual(await readdir(journals), []);
      await writeFile(copy, text);
    }
    fromCopy("run", journals, copies);
    assert.throws(() => fromCopy("run", journals, copies), /nothing is missing from it/);
    append(path, [{ at: "2020-01-01T00:00:00.000Z", ended: true }]);
    assert.equal(bringUp(path, copies), null);
    assert.deepEqual(await linesOf(copy), await linesOf(path));
  });
});

test("on the command line: killed with -9, the journal loses its end, and it takes the copy to go on", { timeout: 90_000 }, async (t) => {
  const { client, faults, calls, data, start, cli } = await commandLine(t);
  const second = await temporary(t);
  const before = { copy: process.env["REWIND_JOURNAL_COPY"], options: process.env["NODE_OPTIONS"] };
  t.after(() => void Object.entries({ REWIND_JOURNAL_COPY: before.copy, NODE_OPTIONS: before.options }).forEach(([name, value]) => (value === undefined ? delete process.env[name] : (process.env[name] = value))));
  process.env["REWIND_JOURNAL_COPY"] = second;
  const same = await cli("smoke", "--live");
  assert.deepEqual([same.code, /on the same device as the first/.test(same.output), calls.arrived.filter((name) => /Create|FromImage/.test(name))], [2, true, []], same.output);

  process.env["NODE_OPTIONS"] = `--import ${anotherDevice(second)}`;
  faults.set("Machine.Create", { how: "slow", ms: 6000 });
  const running = start("smoke", "--live");
  for (const until = Date.now() + 30_000; !calls.arrived.includes("Machine.Create") && Date.now() < until; ) await new Promise((later) => setTimeout(later, 20));
  assert.equal(running.child.exitCode, null, "it was over before it could be killed");
  running.child.kill("SIGKILL");
  await running.ended;
  faults.clear();
  const [file] = await readdir(second);
  const [run, path] = [file!.replace(".jsonl", ""), join(data, "journals", file!)];
  for (const until = Date.now() + 10_000; !calls.done.includes("Machine.Create") && Date.now() < until; ) await new Promise((later) => setTimeout(later, 50));
  const lines = await linesOf(path);
  assert.deepEqual(await linesOf(join(second, file!)), lines);
  await writeFile(path, `${lines.slice(0, 2).join("\n")}\n`);
  const there = await inventory(client);
  assert.ok(there.length > 0, "nothing was left to be found");

  for (const args of [["reap", "--remove"], ["reconcile"], ["recover"], ["recover", run]]) {
    const { code, output } = await cli(...args);
    assert.deepEqual([code, output.includes(`recover ${run} --from-copy`)], [args.length === 2 && args[1] === run ? 2 : 4, true], output);
  }
  assert.deepEqual(await inventory(client), there);
  const back = await cli("recover", run, "--from-copy");
  assert.deepEqual([back.code, await linesOf(path)], [0, lines], back.output);
  const done = await cli("reap", "--remove");
  assert.deepEqual([done.code, /FINISHED/.test(done.output), await inventory(client)], [0, true, []], done.output);
  for (const args of [["recover", "--from-copy"], ["recover", run, "--from-copy", "--confirm", "x"]]) assert.equal((await cli(...args)).code, 2);

  // A run that goes to another computer: its copy has to say so before anybody can carry it away, or this one could have it back.
  const [key, GOES] = [join(data, "key.pem"), "20261227T101112Z-0a0a0a0a"];
  assert.equal((await cli("keygen", key)).code, 0);
  const journal = fileJournal(join(data, "journals", `${GOES}.jsonl`), { run: GOES, apiSha256: apiSha256Of("127.0.0.1"), build: "made-up", process: { ...thisProcess(), startedAt: "long ago" } }, { directory: second, sync: fsyncSync });
  journal.begin({ run: GOES, kind: "network", name: "forklab-source-net" });
  journal.end();
  delete process.env["REWIND_JOURNAL_COPY"];
  const blind = await cli("recover", GOES, "--hand-over", "two.example", "--key", key);
  assert.deepEqual([blind.code, /has a second copy, which has to say as well/.test(blind.output), readJournal(join(data, "journals", `${GOES}.jsonl`)).entries.handed], [2, true, null], blind.output);
  process.env["REWIND_JOURNAL_COPY"] = second;
  const given = await cli("recover", GOES, "--hand-over", "two.example", "--key", key);
  assert.deepEqual([given.code, readJournal(join(second, `${GOES}.jsonl`)).entries.handed], [0, "two.example"], given.output);
  await rm(join(data, "journals", `${GOES}.jsonl`));
  const again = await cli("recover", GOES, "--from-copy");
  assert.deepEqual([again.code, /it was handed over to two\.example/.test(again.output)], [2, true], again.output);
});
