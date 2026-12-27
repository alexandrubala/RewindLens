// SIMULATED. Things that come after their journal was closed, on the vendor's in-memory control plane. The journal says that nothing
// is left, and it is right about all that it saw. What it has written stays as it is, and what comes late is added to it.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { Calls } from "../../src/providers/virtax/calls.ts";
import { fileJournal, OWNER_LABEL } from "../../src/providers/virtax/journal.ts";
import { reconcile, Sightings } from "../../src/providers/virtax/reconcile.ts";
import { carryOut, digestOfPlan, formatPlan, planFor, readJournal, thisProcess, type Confirmed } from "../../src/providers/virtax/recovery.ts";
import { VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";
import { temporary } from "../support/index.ts";
import { note } from "../support/journals.ts";
import { inventory } from "../support/simulated-cluster.ts";

const COMMAND = ["node", "-e", "0"];
const QUICK = { callMs: 250, waitMs: 700, retryMs: 300, teardownMs: 10_000, settleMs: 300 } as const;
const SOON = { timeout: 60_000 };
const SHA = "a".repeat(64);

async function closed(t: TestContext) {
  const cluster = await faultyCluster(t);
  const directory = await temporary(t);
  const path = join(directory, "run-1.jsonl");
  const journal = fileJournal(path, { run: "run-1", apiSha256: SHA, build: "made-up", process: thisProcess() });
  const run = new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", runId: "run-1", ...QUICK, journal });
  const source = await run.boot("source", DEFAULT_IMAGE, COMMAND);
  const kept = Object.fromEntries((["machines", "disks", "networks"] as const).map((kind) => [kind, new Map(cluster.fake.state[kind] as Map<string, unknown>)]));
  assert.deepEqual((await run.cleanup()).left, []);
  assert.deepEqual([journal.end(), readJournal(path).entries.closed, await inventory(cluster.client)], [[], true, []]);
  /** The very thing that the cluster called gone is there again. */
  const back = (kind: "machines" | "disks" | "networks") => {
    for (const [id, thing] of kept[kind]!) (cluster.fake.state[kind] as Map<string, unknown>).set(id, thing);
    return [...kept[kind]!.keys()][0] as string;
  };
  const plan = async (adopt?: readonly string[]) => await (planFor as (...given: unknown[]) => ReturnType<typeof planFor>)(readJournal(path), cluster.client, adopt === undefined ? {} : { adopt });
  const confirm = async (more: object = {}, digest?: string) =>
    await carryOut({ path, client: cluster.client, apiSha256: SHA, settleMs: 300, digest: digest ?? digestOfPlan(await plan((more as { adopt?: string[] }).adopt)), ...more } as Confirmed);
  return { ...cluster, directory, path, run, source, back, plan, confirm };
}
const idsOf = (things: readonly { id: string }[]) => things.map(({ id }) => id);

describe("what comes after its journal was closed", () => {
  test("nothing came, for comparison: there is nothing to plan, and the journal is not written to", SOON, async (t) => {
    const { path, plan, confirm } = await closed(t);
    const before = await readFile(path, "utf8");
    const { remove, gone, unseen, stays } = await plan();
    assert.deepEqual([remove, gone, unseen, stays], [[], [], [], []]);
    await assert.rejects(confirm(), /was finished/);
    assert.deepEqual((await readFile(path, "utf8")).startsWith(before), true);
    assert.equal(readJournal(path).entries.closed, true);
  });

  test("a thing with an id that the journal calls gone is planned, removed on a word, and written behind what was there", SOON, async (t) => {
    const { client, path, back, plan, confirm } = await closed(t);
    const id = back("networks");
    const before = await readFile(path, "utf8");
    const planned = await plan();
    assert.deepEqual([idsOf(planned.remove), planned.stays], [[id], []]);
    assert.match(formatPlan(planned), /came after its journal had called it gone, refused or never made/i);
    assert.equal(await readFile(path, "utf8"), before, "a plan has written something");
    const done = await confirm();
    assert.deepEqual([done.removed, done.left, done.closed, await inventory(client)], [[id], [], true, []]);
    const after = await readFile(path, "utf8");
    assert.ok(after.startsWith(before), "what was written was changed");
    // First that it is there after all, and only then that it is gone. A process killed in between leaves the journal open.
    const added = after.slice(before.length).trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(added.findIndex((line) => line.back === id) < added.findIndex((line) => line.gone === true) && added.some((line) => line.back === id));
    assert.equal(readJournal(path).entries.closed, true);
  });

  test("killed between the two: the journal is open again, so nobody takes the thing for gone", SOON, async (t) => {
    const { client, path, back, faults, confirm } = await closed(t);
    const id = back("networks");
    faults.set("Network.Remove", { how: "no-route" });
    const done = await confirm();
    assert.deepEqual([done.removed, idsOf(done.left), done.closed, await inventory(client)], [[], [id], false, [id]]);
    assert.deepEqual([readJournal(path).entries.closed, readJournal(path).entries.open().map((entry) => entry.id)], [false, [id]]);
    faults.clear();
    assert.deepEqual([(await confirm()).closed, await inventory(client)], [true, []]);
  });

  /** An intent that somebody has given their word for: the cluster never made it and never will. And then it comes. */
  async function vouched(t: TestContext) {
    const all = await closed(t);
    await note(all.path, { n: 90, ask: { run: "run-1", kind: "network", name: "forklab-late-net" } });
    await note(all.path, { n: 90, vouched: "somebody looked and there was nothing" });
    await note(all.path, { closed: true });
    assert.equal(readJournal(all.path).entries.closed, true);
    return all;
  }

  test("the only thing with the name and the mark of an intent that had no answer is that one", SOON, async (t) => {
    const { client, path, run, plan, confirm } = await vouched(t);
    const { id } = await client.network.create({ name: "forklab-late-net", labels: run.labels });
    assert.deepEqual(idsOf((await plan()).remove), [id]);
    assert.deepEqual([(await confirm()).closed, await inventory(client), readJournal(path).entries.vouched()], [true, [], []]);
  });

  test("two with one name: neither is taken, until somebody says which", SOON, async (t) => {
    const { client, path, run, plan, confirm } = await vouched(t);
    const mine = await client.network.create({ name: "forklab-late-net", labels: run.labels });
    const copied = await client.network.create({ name: "forklab-late-net", labels: run.labels });
    const both = [mine.id, copied.id].sort();
    const planned = await plan();
    assert.deepEqual([planned.remove, idsOf(planned.stays)], [[], both]);
    assert.ok(planned.stays.every(({ why }) => /2 things have this name and mark/.test(why)));
    await assert.rejects(confirm(), /was finished/);
    assert.deepEqual(await inventory(client), both);
    // Named by its id, in a plan that says so, whose digest is another one.
    const chosen = await plan([mine.id]);
    assert.deepEqual([idsOf(chosen.remove), idsOf(chosen.stays)], [[mine.id], [copied.id]]);
    await assert.rejects(confirm({}, digestOfPlan(chosen)), /not the plan that was confirmed|was finished/);
    assert.deepEqual(await inventory(client), both);
    const done = await confirm({ adopt: [mine.id] });
    assert.deepEqual([done.removed, idsOf(done.stays), await inventory(client)], [[mine.id], [copied.id], [copied.id]]);
    // The intent has its thing now. So the other one is not the next that is taken for it.
    assert.deepEqual([(await plan()).remove, readJournal(path).entries.closed], [[], true]);
  });

  test("an open intent with two of its name is not guessed at either", SOON, async (t) => {
    const { client, path, run, plan } = await closed(t);
    await note(path, { n: 91, ask: { run: "run-1", kind: "network", name: "forklab-open-net" } });
    await client.network.create({ name: "forklab-open-net", labels: run.labels });
    assert.equal((await plan()).remove.length, 1);
    await client.network.create({ name: "forklab-open-net", labels: run.labels });
    const planned = await plan();
    assert.deepEqual([planned.remove, planned.stays.length, planned.unseen.length], [[], 2, 1]);
  });

  test("what the journal does not know, or what has not its mark, is never planned by itself", SOON, async (t) => {
    const { client, path, run, back, plan, confirm } = await vouched(t);
    const strange = await client.network.create({ name: "forklab-other", labels: run.labels });
    const { [OWNER_LABEL]: _mark, ...unmarked } = run.labels;
    const theirs = await client.network.create({ name: "forklab-late-net", labels: unmarked });
    const foreign = await client.network.create({ name: "forklab-late-net", labels: { ...run.labels, [OWNER_LABEL]: "f".repeat(36) } });
    const planned = await plan();
    assert.deepEqual([planned.remove, idsOf(planned.stays)], [[], [strange.id, theirs.id, foreign.id].sort()]);
    // Whoever names one without the mark is refused, whatever they say. One with the mark is theirs to name.
    for (const id of [theirs.id, foreign.id]) await assert.rejects(plan([id]), /does not carry the mark of this run's journal/);
    await assert.rejects(plan(["net_nothere"]), /there is no net_nothere among what stays/);
    const done = await confirm({ adopt: [strange.id] });
    assert.deepEqual([done.removed, await inventory(client)], [[strange.id], [theirs.id, foreign.id].sort()]);
    // Known by its id, and relabelled since: it is somebody's by now.
    const id = back("networks");
    await client.network.update(id as `net_${string}`, { labels: unmarked });
    assert.ok(!idsOf((await plan()).remove).includes(id));
    assert.match(await readFile(path, "utf8"), /"adopted":\{/);
  });

  test("a look names two of one name as such, and a late one with the way to a plan", SOON, async (t) => {
    const { client, directory, run, back } = await vouched(t);
    const sightings = new Sightings(join(directory, "reconcile.db"));
    t.after(() => sightings.close());
    const look = async () => (await reconcile({ client, calls: new Calls({ callMs: 400, retryMs: 0 }), journals: directory, apiSha256: SHA, sightings, holder: "one" })).found.map(({ standing }) => standing);
    back("networks");
    assert.deepEqual(await look(), ["late"]);
    for (let made = 0; made < 2; made++) await client.network.create({ name: "forklab-late-net", labels: run.labels });
    assert.deepEqual((await look()).sort(), ["disputed", "disputed", "late"]);
  });
});
