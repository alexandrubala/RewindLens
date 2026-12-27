// What `VirtaxRun` makes on a cluster, and from which image. The cluster is the vendor's fake, and nothing here is live.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { VirtaxError, type Client } from "virtax";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { VirtaxLab } from "../../src/providers/virtax/virtax-lab.ts";
import { VirtaxProvider } from "../../src/providers/virtax/virtax-provider.ts";
import { VirtaxRun, type VirtaxRunOptions } from "../../src/providers/virtax/virtax-run.ts";
import type { StorageSeen } from "../../src/providers/virtax/storage.ts";
import { altered } from "../support/simulated-applications.ts";
import { inventory, simulatedCluster } from "../support/simulated-cluster.ts";

const COMMAND = ["node", "-e", ""];
const [A, B] = [`sha256:${"a".repeat(64)}`, `sha256:${"b".repeat(64)}`];
const TAG = "registry.example/guest:22";
const PINNED = `registry.example/guest@${A}`;

/** A cluster that counts the networks it is asked for, can change what it answers, and says what an image stands for. */
async function cluster(t: TestContext, { digest, refuse = 0, answers }: { digest?: string; refuse?: number; answers?: (network: object) => object } = {}) {
  const { client } = await simulatedCluster(t);
  let asked = 0;
  const network = altered(client.network, {
    create: async (described: object) => {
      const mine = ++asked;
      // Long enough for a second boot to come by while the first is still waiting.
      await new Promise((done) => setTimeout(done, 20));
      if (mine <= refuse) throw new VirtaxError({ class: "exhausted", code: "no-address-free", block: "10.0.0.0/16", message: "no address is left" });
      const made = await client.network.create(described);
      return answers?.(made) ?? made;
    },
  });
  const image = digest === undefined ? client.image : altered(client.image, { oci: async (from: `dsk_${string}`, options: object) => ({ ...(await client.image.oci(from, options)), digest }) });
  const watched = altered(client, { network, image }) as Client;
  return { client: watched, asked: () => asked, run: (options: Partial<VirtaxRunOptions> = {}) => new VirtaxRun({ client: watched, cluster: "vendor-fake", runId: "run-1", waitMs: 5000, retryMs: 500, ...options }) };
}
const kinds = async (client: Client) => (await inventory(client)).map((id) => String(id).slice(0, 3)).sort();

test("machines that boot at the same time get a network each, with nobody else on it, and all of it is removed", async (t) => {
  const { client, asked, run } = await cluster(t);
  const made = run();
  const machines = await Promise.all(["one", "two", "three"].map((name) => made.boot(name, DEFAULT_IMAGE, COMMAND)));
  assert.equal(asked(), 3);
  const networks = await client.network.list();
  assert.deepEqual(networks.map(({ name }) => name).sort(), ["forklab-one-net", "forklab-three-net", "forklab-two-net"]);
  assert.deepEqual((await Promise.all(networks.map((each) => client.network.members(each)))).map(({ length }) => length), [1, 1, 1]);
  assert.equal(new Set(machines.map(({ id }) => id)).size, 3);
  const { left, removed } = await made.cleanup();
  assert.deepEqual([left, removed.length, await inventory(client)], [[], 9, []]);
});

test("a fork is on another network than its source, and takes it along when it is released", async (t) => {
  const { client, run } = await cluster(t);
  const made = run();
  const netOf = ({ devices }: { devices: readonly { kind: string }[] }) => (devices.find(({ kind }) => kind === "net") as unknown as { network: string }).network;
  const source = await made.boot("source", DEFAULT_IMAGE, COMMAND);
  const point = await made.capture(source, "p");
  const [one, two] = await Promise.all([made.fork(point, "one"), made.fork(point, "two")]);
  assert.equal(new Set([source, one, two].map(netOf)).size, 3);
  const { removed, left } = await made.release("one");
  assert.deepEqual([removed.includes(netOf(one)), removed.length, left], [true, 3, []]);
  assert.deepEqual((await client.network.list()).map(({ id }) => id as string).sort(), [source, two].map(netOf).sort());
  await made.cleanup();
  assert.deepEqual(await inventory(client), []);
});

test("a network that could not be made fails its machine alone, whose disk is removed all the same", async (t) => {
  const { client, asked, run } = await cluster(t, { refuse: 1 });
  const made = run();
  const both = await Promise.allSettled([made.boot("one", DEFAULT_IMAGE, COMMAND), made.boot("two", DEFAULT_IMAGE, COMMAND)]);
  assert.deepEqual([both.map(({ status }) => status).sort(), asked()], [["fulfilled", "rejected"], 2]);
  await made.boot("three", DEFAULT_IMAGE, COMMAND);
  assert.equal(asked(), 3);
  // The boot that failed had waited for its disk, so nothing comes after this.
  await made.cleanup();
  assert.deepEqual(await inventory(client), []);
});

test("no machine is used on a network that leads out of the cluster", async (t) => {
  const { client, run } = await cluster(t, { answers: (network) => ({ ...network, extern: { kind: "unknown" } }) });
  const made = run();
  await assert.rejects(made.boot("one", DEFAULT_IMAGE, COMMAND), /machine one \(mch_\w+\) is not cut off as it should be: its network is connected to something outside the cluster/);
  await made.cleanup();
  assert.deepEqual(await inventory(client), []);
});

for (const [what, image, now, provenDigest, why] of [
  ["a tag that was moved", TAG, B, A, /registry\.example\/guest:22 now stands for sha256:b+, and the smoke test passed on sha256:a+/],
  ["a digest of which the cluster says that it is another image", PINNED, B, null, /now stands for sha256:b+/],
  ["a proven digest that is not the one in the reference, with a cluster that says nothing", PINNED, undefined, B, /passed on sha256:b+/],
  ["a tag of which the smoke test did not learn what it was", TAG, A, null, /did not say what registry\.example\/guest:22 stood for in the smoke test/],
  ["a tag of which the cluster does not say what it is now", TAG, undefined, A, /does not say what registry\.example\/guest:22 stands for now/],
] as [string, string, string | undefined, string | null, RegExp][]) {
  test(`no machine is made from ${what}`, async (t) => {
    const { client, run } = await cluster(t, now === undefined ? {} : { digest: now });
    const made = run({ provenDigest });
    await assert.rejects(made.boot("source", image, COMMAND), why);
    assert.deepEqual(await client.machine.list(), []);
    assert.deepEqual((await made.cleanup()).left, []);
    assert.deepEqual(await kinds(client), []);
  });
}

for (const [what, image, now, provenDigest] of [
  ["a tag that still stands for what was proven", TAG, A, A],
  ["a reference by its digest, with a cluster that says nothing, as in the recorded live runs", PINNED, undefined, null],
  ["a reference by the digest of a list of images, for which the cluster names the same one of them both times", PINNED, B, B],
] as [string, string, string | undefined, string | null][]) {
  test(`a machine boots from ${what}`, async (t) => {
    const { client, run } = await cluster(t, now === undefined ? {} : { digest: now });
    const made = run({ provenDigest });
    await made.boot("source", image, COMMAND);
    assert.equal((await client.machine.list()).length, 1);
    await made.cleanup();
  });
}

test("nothing calls its memory proven without the image it was proven with", async (t) => {
  const { client } = await cluster(t);
  for (const Made of [VirtaxLab, VirtaxProvider]) {
    assert.throws(() => new Made({ client, image: DEFAULT_IMAGE, runId: "r", cluster: "real", memoryProven: true }), /holds for the image it was made with/);
  }
});

test("a machine is asked for with its size, and one of another size is not used", async (t) => {
  const { client } = await cluster(t);
  const asked: object[] = [];
  const watched = (change: (made: object) => object = (made) => made) =>
    altered(client, { machine: altered(client.machine, { create: async (options: { cpus?: number; memory?: number }) => {
      asked.push({ cpus: options.cpus, memory: options.memory });
      return await client.machine.create(options as never);
    }, watch: async function* (...given: Parameters<Client["machine"]["watch"]>) {
      for await (const now of client.machine.watch(...given)) yield change(now);
    } }) });
  const options = { runId: "run-9", waitMs: 5000 };
  const usual = new VirtaxRun({ ...options, cluster: "vendor-fake", client: watched() });
  const source = await usual.boot("source", DEFAULT_IMAGE, COMMAND);
  await usual.fork(await usual.capture(source, "p"), "fork");
  // A fork cannot be given a size. It has that of the point.
  assert.deepEqual(asked, [{ cpus: 1, memory: 2 ** 30 }, { cpus: undefined, memory: undefined }]);
  await usual.cleanup();

  const larger = new VirtaxRun({ ...options, cluster: "vendor-fake", client: watched(), size: { cpus: 2, memoryBytes: 2 ** 31 } });
  assert.deepEqual(await larger.boot("source", DEFAULT_IMAGE, COMMAND).then(({ cpus, memory }) => ({ cpus, memory })), { cpus: 2, memory: 2 ** 31 });
  await larger.cleanup();

  const other = new VirtaxRun({ ...options, cluster: "vendor-fake", client: watched((made) => ({ ...made, memory: 2 ** 29 })) });
  await assert.rejects(other.boot("source", DEFAULT_IMAGE, COMMAND), /machine source \(mch_\w+\) has 1 processors and 536870912 bytes of memory, and not 1 and 1073741824/);
  await other.cleanup();
  assert.deepEqual(await inventory(client), []);
});

test("a run never has more machines than it may, and one that is released makes room", async (t) => {
  const { client } = await cluster(t);
  const run = new VirtaxRun({ client, cluster: "vendor-fake", runId: "run-9", waitMs: 400, maxMachines: 2 });
  const point = await run.capture(await run.boot("source", DEFAULT_IMAGE, COMMAND), "p");
  await run.fork(point, "one");
  await assert.rejects(run.fork(point, "two"), /two was not made: this run has 2 machines/);
  assert.equal((await client.machine.list()).length, 2);
  const [, two] = await Promise.all([run.release("one"), run.fork(point, "two")]);
  assert.equal(two.name, "forklab-two");
  assert.equal((await client.machine.list()).length, 2);
  await run.cleanup();
  assert.deepEqual(await inventory(client), []);
});

test("what the cluster says of its storage is told once for each moment, and what it does not say is null and not zero", async (t) => {
  const { client } = await simulatedCluster(t);
  const seen: StorageSeen[] = [];
  let calls = 0;
  let looks = 0;
  const counted = altered(client, { disk: altered(client.disk, { get: async (disk: `dsk_${string}`) => (calls++, await client.disk.get(disk)) }), point: altered(client.point, { get: async (point: `pnt_${string}`) => (calls++, looks++, await client.point.get(point)) }) });
  const run = new VirtaxRun({ client: counted, cluster: "vendor-fake", runId: "run-9", waitMs: 5000, observe: { storage: (each) => void seen.push(each) } });
  const source = await run.boot("source", DEFAULT_IMAGE, COMMAND);
  const point = await run.capture(source, "p");
  const fork = await run.fork(point, "fork");
  // It is all from answers that were asked for anyway. The point is asked for once, since a fork looks whether it is still what was captured.
  assert.deepEqual([calls, looks], [1, 1]);
  calls = 0;
  await run.release("fork");
  // What was removed is asked for once, to see that it is gone, and never to describe it.
  assert.equal(calls, 1);
  await run.cleanup();
  assert.equal(calls, 3);
  assert.deepEqual(seen.map(({ kind, moment, name }) => [kind, moment, name]), [
    ["disk", "ready", "forklab-source-boot"], ["point", "ready", "forklab-p"], ["disk", "ready", "forklab-fork-boot"],
    ["machine", "removal", "forklab-fork"], ["disk", "removal", "forklab-fork-boot"],
    ["machine", "removal", "forklab-source"], ["point", "removal", "forklab-p"], ["disk", "removal", "forklab-source-boot"],
  ]);
  const [disk, captured] = seen;
  assert.ok(disk?.kind === "disk" && captured?.kind === "point");
  assert.deepEqual([disk.ownBytes, disk.from, disk.frozen, disk.doubtful, disk.pinned], [null, null, false, null, null]);
  assert.deepEqual([captured.of, captured.cpus, captured.memoryBytes, Object.keys(captured.disks), captured.pinned], [source.id, 1, 2 ** 30, ["boot"], null]);
  const machine = seen.find((each) => each.kind === "machine" && each.id === fork.id);
  assert.ok(machine?.kind === "machine");
  assert.deepEqual(machine.drives.map(({ boot, readBytes, writtenBytes }) => [boot, readBytes, writtenBytes]), [[true, null, null]]);
});

test("nothing is started from a point or a copy that is in doubt, also where the cluster would let that be", async (t) => {
  const { client } = await cluster(t);
  const run = new VirtaxRun({ client, cluster: "vendor-fake", runId: "run-9", waitMs: 5000 });
  const source = await run.boot("source", DEFAULT_IMAGE, COMMAND);
  const good = await run.capture(source, "p");
  await assert.rejects(run.fork({ ...good, doubtful: "a layer it shares was told whole" }, "one"), /point forklab-p \(pnt_\w+\) is in doubt, and nothing is started from it: a layer it shares was told whole/);
  assert.equal((await client.machine.list()).length, 1);
  await run.cleanup();

  for (const [method, what, answer] of [
    ["point", /point forklab-p \(pnt_\w+\) is in doubt/, { doubtful: "in doubt" }],
    ["point", /point forklab-p \(pnt_\w+\) can never be used: its machine stopped/, { failed: "its machine stopped" }],
    ["disk", /disk forklab-one-boot \(dsk_\w+\) is in doubt/, { doubtful: "in doubt" }],
  ] as const) {
    let armed = method === "point";
    const odd = altered(client, { waitForReady: async (thing: { id: string }, options: object) => {
      const ready: object = await client.waitForReady(thing as never, options);
      return armed && thing.id.startsWith(method === "point" ? "pnt_" : "dsk_") ? { ...ready, ...answer } : ready;
    } });
    const other = new VirtaxRun({ client: odd, cluster: "vendor-fake", runId: "run-9", waitMs: 5000 });
    const from = await other.boot("source", DEFAULT_IMAGE, COMMAND);
    const act = async () => {
      const point = await other.capture(from, "p");
      armed = true;
      await other.fork(point, "one");
    };
    await assert.rejects(act(), what);
    assert.equal((await client.machine.list()).length, 1);
    await other.cleanup();
    assert.deepEqual(await inventory(client), []);
  }
});
