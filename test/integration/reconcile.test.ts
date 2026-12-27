// SIMULATED. What is left on a cluster, looked at by a program that has no way to remove anything, and a run that changes computers.
// The cluster is the vendor's in-memory control plane. Another computer is another name in a file, since there is only this one.
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { newKeys, readPrivateKey, readTrustedKey, signed } from "../../src/core/signing.ts";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { Calls } from "../../src/providers/virtax/calls.ts";
import { HANDOVER, HANDOVER_LASTS_MS, handOver, handoverOf, takeOver, type Handover } from "../../src/providers/virtax/handover.ts";
import { fileJournal, OWNER_LABEL } from "../../src/providers/virtax/journal.ts";
import { AlreadyLooking, formatLook, needsSomebody, reconcile, Sightings, type ReconcileOptions } from "../../src/providers/virtax/reconcile.ts";
import { assertRecoverable, carryOut, digestOfPlan, planFor, readJournal, thisProcess } from "../../src/providers/virtax/recovery.ts";
import { VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { commandLine, KEY } from "../support/command-line.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";
import { temporary } from "../support/index.ts";
import { note, rewritten } from "../support/journals.ts";
import { inventory } from "../support/simulated-cluster.ts";

const COMMAND = ["node", "-e", ""];
const QUICK = { callMs: 250, waitMs: 700, retryMs: 300, teardownMs: 10_000, settleMs: 300 } as const;
const SOON = { timeout: 60_000 };
const SHA = "a".repeat(64);

/** As if the process of the journal had been killed. */
const killed = async (path: string) => await rewritten(path, ([header, ...rest]) => [{ ...header, process: { ...header!["process"], startedAt: "long ago" } }, ...rest]);

async function watched(t: TestContext) {
  const cluster = await faultyCluster(t);
  const directory = await temporary(t);
  const sightings = new Sightings(join(directory, "reconcile.db"));
  t.after(() => sightings.close());
  const pathOf = (run: string) => join(directory, `${run}.jsonl`);
  const run = (id: string, expires?: string, callMs: number = QUICK.callMs) =>
    new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", runId: id, ...QUICK, callMs, ...(expires === undefined ? {} : { expires }), journal: fileJournal(pathOf(id), { run: id, apiSha256: SHA, build: "made-up", process: thisProcess() }) });
  const look = async (more: Partial<ReconcileOptions> = {}) =>
    await reconcile({ client: cluster.client, calls: new Calls({ callMs: 400, retryMs: 0 }), journals: directory, apiSha256: SHA, sightings, holder: "one", ...more });
  /** Everything of a look, in as few words as tell two apart. */
  const seen = async (more?: Partial<ReconcileOptions>) => (await look(more)).found.map(({ type, run: of, standing }) => `${of} ${type} ${standing}`).sort();
  return { ...cluster, directory, sightings, pathOf, run, look, seen };
}
const CHANGES = /Create|FromImage|Remove|Stop|Capture|Copy|Update|Start|Egress/;

describe("a look at what is left", () => {
  test("tells what is in use, what a killed run left, and what is somebody else's, and asks for nothing but lists", SOON, async (t) => {
    const { client, calls, look, run, seen, pathOf } = await watched(t);
    await run("going").boot("source", DEFAULT_IMAGE, COMMAND);
    await run("killed").boot("source", DEFAULT_IMAGE, COMMAND);
    await killed(pathOf("killed"));
    await client.network.create({ name: "theirs", labels: { "forklab-run": "elsewhere" } });
    await client.network.create({ name: "copied", labels: { "forklab-run": "killed" } });
    await client.network.create({ name: "nobody's" });
    const [before, arrived] = [await inventory(client), calls.arrived.length];
    assert.deepEqual(await seen(), [
      "elsewhere network unknown-run",
      "going disk in-use", "going machine in-use", "going network in-use",
      "killed disk left", "killed machine left", "killed network left", "killed network without-mark",
    ]);
    assert.deepEqual(calls.arrived.slice(arrived).filter((name) => CHANGES.test(name)), []);
    assert.deepEqual(await inventory(client), before);
    const text = formatLook(await look());
    assert.match(text, /To see a plan: node src\/cli\.ts recover <run>[^]*Nothing was removed, and nothing of this list ever is by itself\./);
    assert.ok(!text.includes("nobody's"));
  });

  test("finds what a journal has lost: a line in the middle makes it say nothing, and one at the end shows on the cluster", SOON, async (t) => {
    const { client, look, run, seen, pathOf } = await watched(t);
    const { owner } = await (async () => {
      await run("killed").boot("source", DEFAULT_IMAGE, COMMAND);
      await killed(pathOf("killed"));
      return readJournal(pathOf("killed")).header;
    })();
    const whole = await readFile(pathOf("killed"), "utf8");
    const lines = whole.trimEnd().split("\n");
    // Its last line but one: gone, changed, or twice.
    for (const [what, damaged] of [
      ["lost", lines.toSpliced(-2, 1)], ["changed", lines.with(-2, lines.at(-2)!.replace(/"at":"\d/, '"at":"1'))], ["twice", lines.toSpliced(-2, 0, lines.at(-2)!)], ["in another order", [...lines.slice(0, -2), lines.at(-1)!, lines.at(-2)!]],
      ["hidden as if it had been cut off", lines.with(-2, `${lines.at(-2)} CUT OFF`)],
    ] as const) {
      await writeFile(pathOf("killed"), `${damaged.join("\n")}\n`);
      assert.throws(() => readJournal(pathOf("killed")), /does not follow the one before it, so a line was changed, lost or put in/, what);
      const { found, unreadable } = await look();
      assert.deepEqual([new Set(found.map(({ standing }) => standing)), unreadable.map(({ name }) => name)], [new Set(["unknown-run"]), ["killed.jsonl"]], what);
      // And so nobody can have anything removed by it either.
      await assert.rejects(carryOut({ path: pathOf("killed"), client, apiSha256: SHA, digest: "0" }), /does not follow/);
    }
    // Nothing in the file shows that its end is missing. The mark on the cluster does.
    await writeFile(pathOf("killed"), `${lines.filter((line) => !line.includes('"kind":"machine"') && !/"made":"mch_/.test(line)).slice(0, -1).join("\n")}\n`);
    const intact = lines.slice(0, lines.findIndex((line) => line.includes('"kind":"machine"')));
    await writeFile(pathOf("killed"), `${intact.join("\n")}\n`);
    assert.equal(readJournal(pathOf("killed")).header.owner, owner);
    assert.ok((await seen()).includes("killed machine not-in-journal"));
    const { stays } = await planFor(readJournal(pathOf("killed")), client);
    assert.deepEqual(stays.map(({ kind, why }) => [kind, why]), [["machine", "the journal does not know it"]]);
  });

  test("keeps in view what had no answer, what came after its journal was closed, and what no list has any more", SOON, async (t) => {
    const { client, faults, look, run, seen, pathOf } = await watched(t);
    faults.set("Network.Create", { how: "unheard" });
    await assert.rejects(run("lost").boot("source", DEFAULT_IMAGE, COMMAND));
    await killed(pathOf("lost"));
    faults.clear();
    const first = await look();
    assert.deepEqual(first.outstanding.map(({ run: of, kind, name }) => [of, kind, name]), [["lost", "network", "forklab-source-net"]]);
    assert.ok(needsSomebody(first));
    // It is still so a day later: time shows nothing.
    assert.equal((await look({ now: () => new Date(Date.now() + 24 * 3600_000) })).outstanding.length, 1);

    // The following healthy run tests reconciliation, not RPC deadlines. Allow time for gRPC
    // scheduling on a shared CI runner; the deliberately unheard call above keeps QUICK.
    const beforeOver = await inventory(client);
    const over = run("over", undefined, 3_000);
    const machine = await over.boot("source", DEFAULT_IMAGE, COMMAND);
    const cleaned = await over.cleanup();
    assert.deepEqual([cleaned.removed.length, cleaned.left], [3, []]);
    assert.deepEqual(await inventory(client), beforeOver, "only the healthy run's three resources have gone");
    await note(pathOf("over"), { closed: true });
    await client.network.create({ name: "forklab-source-net", labels: over.labels });
    assert.ok((await seen()).includes("over network not-in-journal"));
    // The very thing that its journal calls gone. No cluster should do that, and nobody here would know better.
    const { list } = client.machine;
    (client.machine as { list: unknown }).list = async (...given: Parameters<typeof list>) => [...(await list.apply(client.machine, given)), { ...machine, labels: over.labels }];
    assert.ok((await seen()).includes("over machine late"));
    (client.machine as { list: unknown }).list = list;

    await run("killed").boot("source", DEFAULT_IMAGE, COMMAND);
    await killed(pathOf("killed"));
    const [net] = await client.network.list({ labels: { "forklab-run": "killed" } });
    faults.set("Network.List", { how: "empty" });
    assert.deepEqual((await look()).unseen.filter(({ run: of }) => of === "killed"), [{ run: "killed", id: net!.id, kind: "network" }]);
  });

  test("names what is overdue, also of a run that is going on, and since when it was seen here", SOON, async (t) => {
    const { look, run } = await watched(t);
    await run("going", "2026-12-28T10:00:00.000Z").boot("source", DEFAULT_IMAGE, COMMAND);
    const at = (time: string) => ({ now: () => new Date(time) });
    const early = await look(at("2026-12-28T09:00:00.000Z"));
    assert.deepEqual([needsSomebody(early), early.found.some(({ overdue }) => overdue)], [false, false]);
    assert.match(formatLook(early), /Nothing here is left by a run that is over/);
    const late = await look(at("2026-12-28T10:00:00.001Z"));
    assert.ok(needsSomebody(late) && late.found.every(({ overdue, firstSeen }) => overdue && firstSeen === "2026-12-28T09:00:00.000Z"));
    assert.match(formatLook(late), /OVERDUE since 2026-12-28T10:00:00\.000Z/);
  });

  test("has no result where one question has no answer", SOON, async (t) => {
    const { faults, look, run } = await watched(t);
    await run("going").boot("source", DEFAULT_IMAGE, COMMAND);
    for (const method of ["Machine.List", "Point.List", "Disk.List", "Network.List"]) {
      faults.set(method, { how: "unheard" });
      await assert.rejects(look(), new RegExp(method.toLowerCase()));
      faults.clear();
    }
    assert.equal((await look()).found.length, 3, "a look that failed kept the next one out");
  });

  test("is one at a time, and one that took too long writes nothing down", SOON, async (t) => {
    const { faults, look, run, directory } = await watched(t);
    await run("going").boot("source", DEFAULT_IMAGE, COMMAND);
    faults.set("Disk.List", { how: "slow", ms: 200 });
    const [one, other] = await Promise.allSettled([look(), look({ holder: "two" })]);
    assert.deepEqual([one.status, (other as PromiseRejectedResult).reason instanceof AlreadyLooking], ["fulfilled", true]);
    // Its time is over before the lists are there. Somebody else may have looked since.
    await assert.rejects(look({ leaseMs: 50 }), /is not held any more/);
    const other2 = new Sightings(join(directory, "reconcile.db"));
    t.after(() => other2.close());
    assert.equal((await look({ sightings: other2, holder: "three" })).found.length, 3);
  });
});

describe("a run that changes computers", () => {
  async function abandoned(t: TestContext) {
    const { client, run, pathOf, directory, ...rest } = await watched(t);
    await run("run-1").boot("source", DEFAULT_IMAGE, COMMAND);
    const keys = await temporary(t);
    newKeys(join(keys, "mine"));
    newKeys(join(keys, "other"));
    const [key, other, trusted] = [readPrivateKey(join(keys, "mine")), readPrivateKey(join(keys, "other")), readTrustedKey(join(keys, "mine.pub"))];
    /** What the other computer would have made, for this one. Only the names of the two are made up. */
    const forHere = async (given: Handover, change: object = {}, by = key): Promise<Handover> => {
      const path = join(await temporary(t), "theirs.jsonl");
      await writeFile(path, given.journal, { mode: 0o600 });
      await rewritten(path, (lines) => lines.map((line) => ("handed" in line ? { ...line, handed: hostname() } : "journal" in line ? { ...line, process: { ...line["process"], host: "one.example" } } : line)));
      return { ...remade(given, { to: hostname(), from: "one.example", journalSha256: await sha(path), ...change }, by), journal: await readFile(path, "utf8") };
    };
    const remade = (given: Handover, change: object, by = key) => ({ ...given, ...signed(HANDOVER, { ...given.statement, ...change }, by) });
    return { ...rest, client, path: pathOf("run-1"), directory, key, other, trusted, forHere, remade };
  }
  const sha = async (path: string) => (await import("../../src/core/canonical.ts")).sha256(await readFile(path, "utf8"));

  test("is given only when its process is gone, and from then on nobody here can touch it", SOON, async (t) => {
    const { client, path, key, look } = await abandoned(t);
    const give = (to = "two.example", apiSha256 = SHA) => handOver(path, { to, key, apiSha256 });
    const before = await readFile(path, "utf8");
    assert.throws(() => give(), /may not be over: its process, \d+, is still going/);
    assert.equal(await readFile(path, "utf8"), before);
    await killed(path);
    assert.throws(() => give(hostname()), /that is this computer/);
    assert.throws(() => give("two\nexample"), /by the name that it calls itself/);
    assert.throws(() => give("two.example", "b".repeat(64)), /on another cluster/);
    const plan = digestOfPlan(await planFor(readJournal(path), client));
    const { statement, journal } = give();
    assert.deepEqual([statement.run, statement.from, statement.to, journal === (await readFile(path, "utf8"))], ["run-1", hostname(), "two.example", true]);
    await assert.rejects(carryOut({ path, client, apiSha256: SHA, digest: plan }), /was handed over to two\.example, and only there it is recovered/);
    assert.throws(() => give("three.example"), /was handed over to two\.example/);
    // The file can get lost on its way.
    assert.equal(handoverOf(path, { key }).statement.to, "two.example");
    assert.deepEqual([...new Set((await look()).found.map(({ standing }) => standing))], ["in-use"]);
    assert.equal((await inventory(client)).length, 3);
  });

  test("is taken once, by the computer that it is for, from whom that one trusts, and recovered there as any other", SOON, async (t) => {
    const { client, path, key, trusted, forHere } = await abandoned(t);
    await killed(path);
    const given = await forHere(handOver(path, { to: "two.example", key, apiSha256: SHA }));
    const there = await temporary(t);
    const taken = takeOver(JSON.parse(JSON.stringify(given)), there, { trusted, apiSha256: SHA });
    const journal = readJournal(taken);
    assert.deepEqual([journal.entries.taken, journal.entries.handed, journal.header.process.host], [hostname(), null, "one.example"]);
    assert.throws(() => takeOver(given, there, { trusted, apiSha256: SHA }), /a journal of this run is here already/);
    assertRecoverable(journal, SHA);
    const done = await carryOut({ path: taken, client, apiSha256: SHA, digest: digestOfPlan(await planFor(journal, client)), settleMs: 300 });
    assert.deepEqual([done.removed.length, done.left, done.closed, await inventory(client)], [3, [], true, []]);
  });

  test("is not taken on any other word, and then there is nothing here of it", SOON, async (t) => {
    const { path, key, other, trusted, forHere, remade } = await abandoned(t);
    await killed(path);
    const raw = handOver(path, { to: "two.example", key, apiSha256: SHA });
    const good = await forHere(raw);
    const there = await temporary(t);
    const later = new Date(Date.now() + HANDOVER_LASTS_MS + 1);
    for (const [what, given, why, now] of [
      ["for another computer", raw, /it is for two\.example, and this is/],
      ["by a stranger", await forHere(raw, {}, other), /another key/],
      ["changed after it was signed", { ...good, statement: { ...good.statement, run: "run-2" } }, /does not hold/],
      ["with another journal", { ...good, journal: good.journal.replace("source", "sourcf") }, /is not the one that was signed/],
      ["too late", good, /it holds for an hour/, later],
      ["from the future", remade(good, { issuedAt: later.toISOString(), expiresAt: new Date(later.getTime() + 1000).toISOString() }), /it holds for an hour/],
      ["of another cluster", remade(good, { apiSha256: "b".repeat(64) }), /another cluster/],
      ["under another run's name", remade(good, { run: "run-2" }), /something else than what was signed/],
      ["under a name that leads elsewhere", remade(good, { run: "../run-1" }), /no name that a file can have/],
      ["a proof of something else", { ...good, ...signed("forklab.attested-proof/1", good.statement, key) }, /does not hold/],
      ["without a signature", { journal: good.journal }, /not signed/],
    ] as [string, unknown, RegExp, Date?][]) {
      assert.throws(() => takeOver(given, there, { trusted, apiSha256: SHA, ...(now === undefined ? {} : { now }) }), (error: Error) => /^this run was not taken over: /.test(error.message) && why.test(error.message), what);
      assert.deepEqual(await readdir(there), [], what);
    }
  });

  test("a journal from before its lines named each other is read and recovered as it was, and not given away", SOON, async (t) => {
    const { client, path, key } = await abandoned(t);
    await killed(path);
    const lines = (await readFile(path, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
    await writeFile(path, lines.map(({ prev: _prev, ...line }) => `${JSON.stringify("journal" in line ? { ...line, journal: "forklab.journal/1" } : line)}\n`).join(""));
    assert.throws(() => handOver(path, { to: "two.example", key, apiSha256: SHA }), /of the earlier kind/);
    const done = await carryOut({ path, client, apiSha256: SHA, digest: digestOfPlan(await planFor(readJournal(path), client)), settleMs: 300 });
    assert.deepEqual([done.removed.length, done.closed, await inventory(client)], [3, true, []]);
    assert.ok(!(await readFile(path, "utf8")).includes('"prev"'));
  });

  test("a journal that was only copied to another computer is refused there", SOON, async (t) => {
    const { path } = await abandoned(t);
    await rewritten(path, ([header, ...rest]) => [{ ...header, process: { ...header!["process"], startedAt: "long ago", host: "one.example" } }, ...rest]);
    assert.throws(() => assertRecoverable(readJournal(path), SHA), /was begun on another computer/);
    // Nor does it help to write into it that it was taken over, without anybody having given it.
    await note(path, { taken: hostname(), keyId: "0" });
    assert.throws(() => readJournal(path), /by a computer that it was not handed to/);
  });
});

test("on the command line: a look, a key, a run that is given away, and what does not fit", { timeout: 90_000 }, async (t) => {
  const { cli, client, data, start, calls } = await commandLine(t);
  const clean = await cli("reconcile");
  assert.equal(clean.code, 0, clean.output);
  assert.match(clean.output, /Nothing here is left by a run that is over/);
  await client.network.create({ name: "theirs", labels: { "forklab-run": "elsewhere", [OWNER_LABEL]: "canary-mark" } });
  const [twice, stopped] = await Promise.all([
    cli("reconcile", "--every", "10", "--times", "1"),
    (async () => {
      const running = start("reconcile", "--every", "86400");
      await running.said(/Nothing was removed|NOT KNOWN/);
      running.child.kill("SIGTERM");
      return await running.ended;
    })(),
  ]);
  // Both looked at once. Either one saw the network, or it was told that somebody is looking.
  for (const { code, output } of [twice, stopped]) assert.ok((code === 4 && /unknown|no journal of/.test(output)) || (code === 3 && /another process is looking/.test(output)), output);
  const found = await cli("reconcile");
  assert.deepEqual([found.code, /net_\w+ {2}theirs {2}elsewhere/.test(found.output), found.output.includes("canary-mark")], [4, true, false], found.output);

  const key = join(data, "key");
  assert.match((await cli("keygen", key)).output, /Key +[0-9a-f]{64}/);
  assert.equal((await cli("keygen", key)).code, 2);
  const run = "20261227T101112Z-0a0a0a0a";
  const [{ apiSha256Of }] = [await import("../../src/live/settings.ts")];
  const journals = join(data, "journals");
  await (await import("node:fs/promises")).mkdir(journals, { mode: 0o700, recursive: true });
  fileJournal(join(journals, `${run}.jsonl`), { run, apiSha256: apiSha256Of("127.0.0.1"), build: "made-up", process: { ...thisProcess(), startedAt: "long ago" } });
  const given = await cli("recover", run, "--hand-over", "two.example", "--key", key);
  assert.equal(given.code, 0, given.output);
  const file = join(data, "handovers", `${run}.json`);
  const refused = await cli("recover", "--take-over", file, "--trust", `${key}.pub`);
  assert.deepEqual([refused.code, /it is for two\.example/.test(refused.output)], [2, true], refused.output);
  assert.match((await cli("recover", run)).output, /was handed over to two\.example/);
  for (const [args, why] of [
    [["recover", run, "--hand-over", "three.example", "--key", key], /was handed over to two\.example/],
    [["recover", run, "--hand-over", "two.example"], /to hand a run over/],
    [["recover", "--hand-over", "two.example", "--key", key], /to hand a run over/],
    [["recover", "../x", "--hand-over", "two.example", "--key", key], /there is no run/],
    [["recover", "--take-over", file], /to take a run over/],
    [["recover", run, "--take-over", file, "--trust", `${key}.pub`], /to take a run over/],
    [["recover", run, "--hand-over", "two.example", "--key", key, "--confirm", "x"], /go with a plan/],
    [["reconcile", "--times", "2"], /--times goes with --every/],
    [["reconcile", "--every", "1"], /--every takes a whole number from 10/],
    [["reconcile", "--confirm", "x"], /--confirm belongs to recover/],
    [["keygen"], /takes the name of one new file/],
  ] as [string[], RegExp][]) {
    const { code, output } = await cli(...args);
    assert.deepEqual([code, why.test(output), output.includes(KEY)], [2, true, false], output);
  }
  assert.deepEqual(calls.arrived.filter((name) => CHANGES.test(name)), ["Network.Create"]);
});
