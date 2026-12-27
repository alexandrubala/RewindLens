// Whole benchmarks on a prepared disk, over the SDK's protocol, on SIMULATED machines behind the vendor's fake. Nothing is
// live, and no test expects anything of a time. The fake is one for the whole process, so these run one after another.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, renameSync, rmdirSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { VirtaxError } from "virtax";
import { benchmark, type BenchmarkOptions } from "../../src/benchmark/benchmark.ts";
import { changedParts, preparedBenchmark } from "../../src/benchmark/prepared.ts";
import { followsFromPrepared, formatPrepared } from "../../src/benchmark/prepared-report.ts";
import { isIntactBenchmark, sealBenchmark } from "../../src/benchmark/report.ts";
import { eventStream, type ForkLabEvent } from "../../src/experiment/events.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { contentsBy, NOT_READ, READER } from "../../src/providers/virtax/disk-contents.ts";
import { PristineDisk } from "../../src/providers/virtax/pristine-disk.ts";
import type { StorageSeen } from "../../src/providers/virtax/storage.ts";
import { formatStorage, StorageTally } from "../../src/providers/virtax/storage-summary.ts";
import { temporary } from "../support/index.ts";
import { altered, IMAGE, labOn, simulatedApplications, type Faults } from "../support/simulated-applications.ts";
import { inventory } from "../support/simulated-cluster.ts";
import { RUN } from "../support/page.ts";

const WHOLE = readTrace(tracePath("payouts"));
/** The witness and one event of no account. */
const SHORT = { ...WHOLE, events: WHOLE.events.filter(({ id }) => ["p01", "p05", "p07", "p09"].includes(id)) };
const DIGEST = `sha256:${"a".repeat(64)}`;

interface Oddities extends Faults {
  readonly provenDigest?: string;
  /** What the cluster says a disk stands for. The vendor's fake says nothing. */
  readonly digestOf?: (disk: { name?: string | undefined }) => string;
  /** Called before a disk is made from the image, and before one is copied. */
  readonly beforeImage?: () => void;
  readonly beforeCopy?: (name: string) => void;
  readonly neverReady?: boolean;
  /** What the cluster says of the disk from the image, from the start. */
  readonly doubtful?: string;
  readonly waitMs?: number;
  readonly pin?: boolean;
  readonly compareContents?: boolean;
  /** What the cluster answers when it is asked for the pin and for how far it is. */
  readonly pinned?: (asked: number) => object;
}

/** A simulated cluster that writes down every disk made from an image or copied. */
async function prepared(t: TestContext, { provenDigest, digestOf, beforeImage, beforeCopy, neverReady, doubtful, waitMs = 10_000, pin, compareContents, pinned, ...faults }: Oddities = {}) {
  const cluster = await simulatedApplications(t, faults);
  const { client, fake } = cluster;
  const images: { id: string; image: string; labels: unknown; machinesBefore: number }[] = [];
  const copies: { id: string; from: string; name: string; labels: unknown }[] = [];
  const disk = altered(client.disk, {
    fromImage: async (image: string, described: { labels: object }) => {
      beforeImage?.();
      const made = await client.disk.fromImage(image, described as object);
      images.push({ id: made.id, image, labels: described.labels, machinesBefore: cluster.created.length });
      if (neverReady) Object.assign(fake.state["disks"].get(made.id), { ready: false, waiting: "the pool is full" });
      if (doubtful !== undefined) Object.assign(fake.state["disks"].get(made.id), { doubtful });
      return made;
    },
    copy: async (from: string | { id: string }, described: { name: string; labels: object }) => {
      beforeCopy?.(described.name);
      const made = await client.disk.copy(from as `dsk_${string}`, described as object);
      copies.push({ id: made.id, from: typeof from === "string" ? from : from.id, name: described.name, labels: described.labels });
      return made;
    },
  });
  let asked = 0;
  const pins = pinned === undefined ? {} : {
    pin: async (from: { id: `dsk_${string}` }) => ({ ...(await client.disk.pin(from.id)), pinned: pinned(asked++) }),
    get: async (from: { id: `dsk_${string}` }) => ({ ...(await client.disk.get(from.id ?? from)), pinned: pinned(asked++) }),
  };
  const image = altered(client.image, digestOf === undefined ? {} : {
    oci: async (from: `dsk_${string}` | { id: `dsk_${string}` }, options: object) => ({ ...(await client.image.oci(from as `dsk_${string}`, options)), digest: digestOf(await client.disk.get(from as `dsk_${string}`)) }),
  });
  const watched = { ...cluster, client: altered(client, { disk: altered(disk, pins), image }) };
  const seen: StorageSeen[] = [];
  const source = new PristineDisk({
    ...(pin === undefined ? {} : { pin }),
    ...(compareContents === undefined ? {} : { compareContents }),
    lab: { client: watched.client, cluster: "vendor-fake", image: IMAGE, runId: "diagnosis-1", waitMs, retryMs: 2000, observe: { storage: (each) => void seen.push(each) }, ...(provenDigest === undefined ? {} : { provenDigest }) },
  });
  return { cluster: watched, source, images, copies, seen };
}

async function run(source: PristineDisk, options: Partial<BenchmarkOptions> = {}) {
  const events: ForkLabEvent[] = [];
  const log = eventStream({ runId: "test", provider: source.info }, [(event) => events.push(event)]);
  const result = await preparedBenchmark({
    incident: incidentOf("payouts"), trace: SHORT, workloads: [50], pairs: 2, parallel: 2, maxMs: 600_000, execTimeoutMs: 20_000,
    ...options,
    source,
    emit: (type, data, branch) => (log(type, data, branch), options.emit?.(type, data, branch)),
  });
  return { ...result, events, report: sealBenchmark(RUN, result.body, result.evidence) };
}

const bootDiskOf = ({ devices }: { devices: readonly { kind: string; name: string }[] }) => (devices.find(({ kind, name }) => kind !== "net" && name === "boot") as unknown as { disk: string | { id: string } }).disk;

test("the image is asked for once, and every machine of both arms that boots does so from a copy of that disk", async (t) => {
  const { cluster, source, images, copies } = await prepared(t);
  const { body, evidence, report, events } = await run(source);
  assert.deepEqual([body.schema, body.outcome, body.equivalent, body.problems, body.cleanedUp, body.provider.live], ["rewind.prepared-benchmark/1", "measured", true, [], true, false]);

  assert.deepEqual(images.map(({ image, machinesBefore }) => [image, machinesBefore]), [[IMAGE, 0]]);
  const pristine = images[0]!.id;
  assert.equal(evidence.preparation.disk!.id, pristine);
  // Its label is another than that of the machines and copies, or the first sample's cleanup would have taken it.
  assert.deepEqual(images[0]!.labels, { "forklab-run": "diagnosis-1-pristine" });
  assert.equal(evidence.preparation.disk!.label, "forklab-run=diagnosis-1-pristine");
  assert.ok(copies.every(({ labels }) => JSON.stringify(labels) === JSON.stringify({ "forklab-run": "diagnosis-1" })));

  // No machine shares a disk with another one, and none was given the prepared disk.
  const booted = cluster.created.map((machine) => bootDiskOf(machine as never)).map((disk) => (typeof disk === "string" ? disk : disk.id));
  assert.equal(new Set(booted).size, cluster.created.length);
  assert.ok(!booted.includes(pristine));
  assert.deepEqual(new Set(booted), new Set(copies.map(({ id }) => id)));
  const fromPristine = copies.filter(({ from }) => from === pristine);
  // The diagnosis that plans boots a source, and what it starts anew. Then each of the two pairs boots one for the fork arm
  // and one for every replay of the other.
  const selections = body.plans[0]!.selections.length;
  const named = (pattern: RegExp) => fromPristine.filter(({ name }) => pattern.test(name)).length;
  assert.deepEqual([named(/^forklab-source-boot$/), named(/^forklab-restart-\d+-boot$/)], [1 + 2, 2 * selections]);
  assert.deepEqual(copies.filter(({ from, name }) => from !== pristine && /source|restart|reset/.test(name)), []);

  assert.deepEqual(evidence.samples.map(({ pair, arm, first }) => [pair, arm, first]), [[1, "fork", true], [1, "restart", false], [2, "restart", true], [2, "fork", false]]);
  for (const { arm, operations, sourceInstance, replays, mostMachinesAtOnce } of evidence.samples) {
    const count = (kind: string) => operations.filter(({ operation }) => operation.endsWith(`.${kind}`)).length;
    assert.deepEqual([count("pristine-copy"), count("disk-copy"), count("image-disk")], arm === "fork" ? [1, selections, 0] : [selections, 0, 0]);
    // The source goes on in every fork, and nothing goes on from one restart to the next.
    assert.equal(new Set(replays.map(({ instance }) => instance)).size, arm === "fork" ? 1 : selections);
    if (arm === "fork") assert.equal(replays[0]!.instance, sourceInstance);
    // As many at once in both arms, and the source on top of them in one.
    assert.equal(mostMachinesAtOnce, arm === "fork" ? 3 : 2);
  }
  const replays = 2 * selections;
  const [fork, restart] = evidence.resources;
  assert.deepEqual([fork!.machinesBooted, fork!.warmUps, fork!.pointsCaptured, fork!.machinesForked, fork!.sourcesKept, fork!.copiesOfPreparedDisk, fork!.copiesOfPointDisk, fork!.disksFromImage], [2, 2, 2, replays, 2, 2, replays, 0]);
  assert.deepEqual([restart!.machinesBooted, restart!.warmUps, restart!.pointsCaptured, restart!.machinesForked, restart!.sourcesKept, restart!.copiesOfPreparedDisk, restart!.copiesOfPointDisk, restart!.disksFromImage], [replays, replays, 0, 0, 0, replays, 0, 0]);

  assert.deepEqual([evidence.removal.removed, evidence.removal.left, await inventory(cluster.client)], [[pristine], [], []]);
  assert.match(evidence.comparison.withheld!, /simulated machines/);
  assert.deepEqual([isIntactBenchmark(report), followsFromPrepared(report)], [true, true]);
  const types = events.map(({ type }) => type);
  assert.deepEqual([types[0], types.at(-2), types.at(-1)], ["preparation.finished", "prepared-disk.removed", "benchmark.finished"]);
  assert.deepEqual(events.filter(({ type }) => type === "benchmark.finished").map(({ data }) => (data as { digest: string }).digest), [report.digest]);
  const text = formatPrepared(report);
  assert.match(text, /^RewindLens benchmark on a prepared disk, NOT LIVE\n/);
  assert.match(text, /kept {7}the source machine, the captured point/);
  assert.match(text, /Preparation {2}[\d.]+ ms, once\. Removing the disk took [\d.]+ ms, once\. Neither is in the totals/);
  assert.doesNotMatch(text, /times as long/);
});

test("it asks what the original mode asks, with the same answers, and concludes the same each time", async (t) => {
  const { cluster, source } = await prepared(t);
  const one = await run(source, { pairs: 1 });
  const again = new PristineDisk({ lab: { client: cluster.client, cluster: "vendor-fake", image: IMAGE, runId: "another", waitMs: 10_000, retryMs: 2000 } });
  const two = await run(again, { pairs: 1 });
  assert.equal(one.report.digest, two.report.digest);
  const original = await benchmark({
    source: { info: source.info, forks: "memory", open: (timed) => labOn(cluster, timed === undefined ? {} : { observe: { timed } }) },
    incident: incidentOf("payouts"), trace: SHORT, workloads: [50], pairs: 1, parallel: 2, maxMs: 600_000, execTimeoutMs: 20_000, emit: () => {},
  });
  assert.deepEqual(one.body.plans, original.body.plans);
  assert.deepEqual([one.body.trace, one.body.incident, one.body.settings], [original.body.trace, original.body.incident, original.body.settings]);
  assert.equal(original.body.schema, "rewind.benchmark/1");
});

test("another run's disks are left alone, also one that was prepared for it", async (t) => {
  const { cluster, source } = await prepared(t);
  for (const run of ["theirs", "theirs-pristine", "diagnosis-1-pristine-too"]) await cluster.client.disk.fromImage(IMAGE, { name: "forklab-pristine", labels: { "forklab-run": run } });
  const before = await inventory(cluster.client);
  const { body } = await run(source, { pairs: 1 });
  assert.deepEqual([body.outcome, body.cleanedUp], ["measured", true]);
  assert.deepEqual(await inventory(cluster.client), before);
});

test("an image that no longer stands for what the smoke test ran is refused before any machine is made", async (t) => {
  const { cluster, source } = await prepared(t, { provenDigest: DIGEST, digestOf: () => `sha256:${"b".repeat(64)}` });
  const { body, evidence, report } = await run(source);
  assert.equal(body.outcome, "inconclusive");
  assert.match(body.problems.join(), /could not be prepared, so nothing was measured: .* now stands for sha256:b+, and the smoke test passed on sha256:a+/);
  assert.deepEqual([cluster.created, evidence.samples, evidence.resources, evidence.amortized, evidence.comparison.workloads], [[], [], [], [], []]);
  assert.deepEqual([body.cleanedUp, evidence.removal.removed.length, await inventory(cluster.client)], [true, 1, []]);
  assert.match(formatPrepared(report), /NOT PREPARED/);
  assert.equal(followsFromPrepared(report), true);
});

test("with the digest that was proven it runs, and says which one", async (t) => {
  const { source } = await prepared(t, { provenDigest: DIGEST, digestOf: () => DIGEST });
  const { body } = await run(source, { pairs: 1 });
  assert.deepEqual([body.outcome, body.bootDisk], ["measured", { reference: IMAGE, digest: DIGEST }]);
});

test("a copy that stands for another image boots nothing", async (t) => {
  const { cluster, source } = await prepared(t, { digestOf: ({ name }) => (name === "forklab-restart-2-boot" ? `sha256:${"c".repeat(64)}` : DIGEST) });
  const { body } = await run(source, { pairs: 1 });
  assert.equal(body.outcome, "inconclusive");
  assert.match(body.problems.join(), /restart, pair 1.*a copy of the prepared disk stands for sha256:c+, and the disk for sha256:a+/);
  assert.ok(cluster.created.every(({ name }) => name !== "forklab-restart-2"));
  assert.deepEqual(await inventory(cluster.client), []);
});

test("an image that cannot be fetched, or not in time, leaves nothing measured and nothing behind", async (t) => {
  await t.test("refused", async (t) => {
    const { cluster, source } = await prepared(t, { beforeImage: () => { throw new Error("no such image"); } });
    const { body, evidence } = await run(source);
    assert.deepEqual([body.outcome, body.plans, evidence.samples, evidence.preparation.disk], ["inconclusive", [], [], null]);
    assert.match(body.problems.join(), /could not be prepared.*no such image/);
    assert.deepEqual(await inventory(cluster.client), []);
  });
  await t.test("never ready", async (t) => {
    const { cluster, source } = await prepared(t, { neverReady: true, waitMs: 300 });
    const { body, evidence } = await run(source);
    assert.match(body.problems.join(), /it was not ready within 300 ms; the cluster says: the pool is full/);
    // The disk that was being made has the label, and goes too.
    assert.deepEqual([body.cleanedUp, evidence.removal.removed.length, cluster.created, await inventory(cluster.client)], [true, 1, [], []]);
  });
});

test("a refusal that passes by itself is asked again, and one that does not costs its pair", async (t) => {
  await t.test("passes", async (t) => {
    let refusals = 2;
    const { cluster, source } = await prepared(t, {
      beforeCopy: (name) => {
        if (name === "forklab-restart-1-boot" && refusals-- > 0) throw new VirtaxError({ class: "conflict", code: "disk-not-let-go", disk: "dsk_simulated", worker: "worker-1", message: "a worker has not let the disk go yet" });
      },
    });
    const { body } = await run(source, { pairs: 1 });
    assert.deepEqual([body.outcome, body.problems, refusals < 0], ["measured", [], true]);
    assert.deepEqual(await inventory(cluster.client), []);
  });
  await t.test("stays", async (t) => {
    let restarts = 0;
    const { cluster, source } = await prepared(t, {
      beforeCopy: (name) => {
        if (name === "forklab-restart-1-boot" && ++restarts === 2) throw new VirtaxError({ class: "exhausted", code: "no-room", message: "the pool is full" });
      },
    });
    const { body, evidence, report } = await run(source, { pairs: 3 });
    assert.deepEqual([body.outcome, body.equivalent, evidence.samples.length], ["inconclusive", false, 6]);
    assert.match(body.problems.join(), /restart, pair 2.*the pool is full/);
    // Both samples of that pair are kept as they are, and in no figure.
    assert.deepEqual(evidence.resources.map(({ arm, samples }) => [arm, samples]), [["fork", 2], ["restart", 2]]);
    assert.deepEqual([evidence.comparison.workloads, body.cleanedUp, await inventory(cluster.client)], [[], true, []]);
    assert.match(formatPrepared(report), /INCONCLUSIVE/);
  });
});

test("a prepared disk that cannot be removed, or that changed meanwhile, makes it inconclusive", async (t) => {
  await t.test("not removed", async (t) => {
    const { cluster, source, images } = await prepared(t, { keepsDisk: /pristine/ });
    const { body, evidence } = await run(source, { pairs: 1 });
    assert.deepEqual([body.outcome, body.cleanedUp, evidence.cleanup.left], ["inconclusive", false, []]);
    assert.deepEqual(evidence.removal.left.map(({ id }) => id), [images[0]!.id]);
    assert.deepEqual(await inventory(cluster.client), [images[0]!.id]);
  });
  for (const [what, change, problem] of [
    ["changed", { size: 1 }, /^the prepared disk is no longer as it was made: its size is 1 and was \d+$/],
    ["of another architecture", { architecture: "ARCHITECTURE_ARM64" }, /^the prepared disk is no longer as it was made: its architecture is arm64 and was [\w-]+$/],
    ["frozen", { frozen: true }, /^the prepared disk is no longer as it was made: it is frozen, and so a point holds it$/],
    ["not ready", { ready: false }, /^the prepared disk is no longer as it was made: it is not ready$/],
    ["in doubt", { doubtful: "a layer it shares names a place that another layer holds, token=canary-1" }, /^the prepared disk is in doubt, and so is all that was measured with it: a layer it shares names a place that another layer holds, token=\[redacted\]$/],
  ] as const) {
    await t.test(what, async (t) => {
      const { cluster, source, images } = await prepared(t);
      // After the last sample, so that nothing but the look at the disk can find it.
      let samples = 0;
      const { body, evidence, report } = await run(source, { pairs: 1, emit: (type) => void (type === "sample.finished" && ++samples === 2 && Object.assign(cluster.fake.state["disks"].get(images[0]!.id), change)) });
      assert.deepEqual([body.outcome, body.problems.slice(1)], ["inconclusive", what === "frozen" ? ["the prepared disk could not be removed"] : []]);
      assert.match(body.problems[0]!, problem);
      assert.deepEqual([evidence.inspection!.problem, evidence.inspection!.contentsCompared], [body.problems[0], false]);
      assert.doesNotMatch(formatPrepared(report), /it was as it was made/);
      assert.deepEqual(await inventory(cluster.client), what === "frozen" ? [images[0]!.id] : []);
    });
  }
  await t.test("of another image", async (t) => {
    let looks = 0;
    const { source } = await prepared(t, { digestOf: ({ name }) => (name === "forklab-pristine" && ++looks > 1 ? `sha256:${"d".repeat(64)}` : DIGEST) });
    const { body } = await run(source, { pairs: 1 });
    assert.match(body.problems.join(), /its digest is sha256:d+ and was sha256:a+/);
  });
});

test("being stopped, before or while measuring, removes the prepared disk too", async (t) => {
  await t.test("before", async (t) => {
    const { cluster } = await prepared(t);
    const source = new PristineDisk({ lab: { client: cluster.client, cluster: "vendor-fake", image: IMAGE, runId: "diagnosis-1", signal: AbortSignal.abort(new Error("the run was stopped")) } });
    const { body } = await run(source);
    assert.match(body.problems.join(), /the run was stopped/);
    assert.deepEqual([cluster.created, await inventory(cluster.client)], [[], []]);
  });
  await t.test("while measuring", async (t) => {
    const { cluster, source } = await prepared(t);
    const stop = new AbortController();
    const { body, evidence } = await run(source, { signal: stop.signal, emit: (type) => void (type === "sample.finished" && stop.abort(new Error("the run was stopped"))) });
    assert.deepEqual([body.outcome, evidence.samples.length, evidence.comparison.workloads, body.cleanedUp], ["inconclusive", 1, [], true]);
    assert.match(body.problems.join(), /the run was stopped/);
    assert.deepEqual(await inventory(cluster.client), []);
  });
});

test("a disk that nobody can vouch for from the start is given to no machine", async (t) => {
  const { cluster, source } = await prepared(t, { doubtful: "a layer it shares was told whole", beforeCopy: () => assert.fail("it was copied") });
  const { body, evidence } = await run(source, { pairs: 1 });
  assert.match(body.problems.join(), /could not be prepared, so nothing was measured: disk forklab-pristine \(dsk_\w+\) is in doubt, and nothing is started from it: a layer it shares was told whole/);
  assert.deepEqual([body.outcome, evidence.samples, evidence.inspection, cluster.created, await inventory(cluster.client)], ["inconclusive", [], null, [], []]);
});

test("the report says what was looked at, and that what the disk holds was not compared", async (t) => {
  const { cluster, source, seen, images } = await prepared(t);
  const { evidence, report, body } = await run(source, { pairs: 1 });
  // It takes two machines more to compare that, and nobody asked for them.
  assert.deepEqual([body.outcome, body.problems, cluster.created.filter(({ name }) => name!.includes("contents"))], ["measured", [], []]);
  assert.deepEqual(evidence.inspection, { problem: null, lookedAt: ["listed under its label", "used by nothing", "ready", "not frozen", "not in doubt", "size", "architecture", "image"], contentsCompared: false });
  assert.match(formatPrepared(report), /by what the cluster says of it\. What it holds was not compared/);
  assert.ok(!("readWhole" in body.bootDisk!) && !("pinned" in body.bootDisk!) && !("pinned" in evidence.preparation.disk!));
  assert.doesNotMatch(formatPrepared(report), /PINNED/);
  // A report from before does not have it, and is still whole and printed as it was.
  const { inspection: _, ...before } = evidence;
  const old = sealBenchmark(RUN, body, before);
  assert.deepEqual([isIntactBenchmark(old), followsFromPrepared(old), /was not compared/.test(formatPrepared(old))], [true, true, false]);
  // The prepared disk is described like all others: when it is ready, and before it goes.
  assert.deepEqual(seen.filter(({ id }) => id === images[0]!.id).map(({ kind, moment }) => [kind, moment]), [["disk", "ready"], ["disk", "removal"]]);
});

test("a disk is pinned only when that is asked for, and measured only when the pin is whole", async (t) => {
  await t.test("whole, after a while", async (t) => {
    const on = (count: number) => ({ on: ["worker-1", "worker-2", "worker-3"].slice(0, count), workers: 3 });
    const { cluster, source, seen } = await prepared(t, { pin: true, pinned: (asked) => on(Math.min(asked, 3)) });
    const { body, evidence, report } = await run(source, { pairs: 1 });
    assert.deepEqual([body.outcome, body.bootDisk], ["measured", { reference: IMAGE, digest: null, pinned: true }]);
    const { pinned } = evidence.preparation.disk!;
    assert.equal(pinned!.workers, 3);
    assert.ok(pinned!.ms > 0 && pinned!.ms <= evidence.preparation.ms);
    assert.match(formatPrepared(report), /PINNED: all of it was on 3 workers before the first sample/);
    assert.ok(seen.every((each) => each.kind !== "point" || each.pinned === null));
    assert.deepEqual(await inventory(cluster.client), []);
  });
  await t.test("never whole", async (t) => {
    const { cluster, source } = await prepared(t, { pin: true, waitMs: 700, pinned: () => ({ on: ["worker-1"], workers: 2, waiting: "worker-2's own disk has no room for all of it" }) });
    const { body, evidence } = await run(source, { pairs: 1 });
    assert.match(body.problems.join(), /the prepared disk is on 1 of 2 workers after 700 ms, and a disk that is pinned in part is not measured; the cluster says: worker-2's own disk has no room/);
    assert.deepEqual([body.outcome, evidence.samples, cluster.created, await inventory(cluster.client)], ["inconclusive", [], [], []]);
  });
});

describe("what the prepared disk holds, where that is to be compared", () => {
  async function folder(t: TestContext): Promise<string> {
    const root = await temporary(t);
    await mkdir(join(root, "usr/lib"), { recursive: true });
    await mkdir(join(root, "etc"));
    await Promise.all([writeFile(join(root, "usr/lib/a.js"), "one"), writeFile(join(root, "etc/hosts"), "one"), symlink("a.js", join(root, "usr/lib/link"))]);
    return root;
  }

  test("is read before the first sample and after the last, by a machine of its own on a copy, in the time of neither arm", async (t) => {
    const root = await folder(t);
    const read: string[] = [];
    const { cluster, source, copies, images } = await prepared(t, { compareContents: true, files: (machine) => (read.push(machine), root) });
    const { body, evidence, report, events } = await run(source, { pairs: 1 });
    assert.deepEqual([body.outcome, body.problems, body.cleanedUp, read], ["measured", [], true, ["forklab-contents-before", "forklab-contents-after"]]);
    const { contentsCompared, contents, problem } = evidence.inspection!;
    assert.deepEqual([contentsCompared, problem, contents!.before.parts, Object.keys(contents!.before.parts), contents!.before.files], [true, null, contents!.after!.parts, ["/etc", "/usr"], 1]);
    // Both from copies of the prepared disk, and with its label, so that whoever removes that disk finds them.
    const theirs = copies.filter(({ name }) => /contents-(before|after)-boot$/.test(name));
    assert.deepEqual(theirs.map(({ from, labels }) => [from, labels]), Array(2).fill([images[0]!.id, { "forklab-run": "diagnosis-1-pristine" }]));
    assert.ok(evidence.samples.every(({ operations }) => operations.every(({ operation }) => !operation.includes("contents"))));
    assert.ok(evidence.resources.every(({ copiesOfPreparedDisk, machinesBooted }) => copiesOfPreparedDisk === machinesBooted));
    const order = events.map(({ type }) => type);
    assert.ok(order.indexOf("preparation.finished") < order.indexOf("sample.finished"));
    assert.match(formatPrepared(report), /says of it\. That says nothing of what it holds\n +What it holds is what it held before the first sample: 1 files with 3 bytes/);
    // Reading all of it may do for the samples what a pin does, so it is in the part of the report that has the digest.
    assert.deepEqual([body.bootDisk!.readWhole, /not to be set beside a run without one/.test(formatPrepared(report))], [true, true]);
    assert.ok(followsFromPrepared(report));
    assert.deepEqual(await inventory(cluster.client), []);
  });

  test("leaves no machine of its own at work while something is measured", async (t) => {
    const root = await folder(t);
    const { cluster, source } = await prepared(t, { compareContents: true, files: () => root });
    const { id: disk } = (await source.prepare())!;
    await source.contents!("contents-before");
    const left = await inventory(cluster.client);
    assert.deepEqual([left.length, left.every((each) => JSON.stringify(each).includes(disk))], [1, true], JSON.stringify(left));
    await source.remove();
    assert.deepEqual(await inventory(cluster.client), []);
  });

  test("makes the benchmark inconclusive when it has changed, though the cluster says that the disk is as it was", async (t) => {
    const root = await folder(t);
    const { cluster, source } = await prepared(t, { compareContents: true, files: (machine) => {
      if (machine.endsWith("after")) writeFileSync(join(root, "usr/lib/a.js"), "two");
      return root;
    } });
    const { body, evidence, report } = await run(source, { pairs: 1 });
    assert.deepEqual([body.outcome, evidence.inspection!.problem, evidence.inspection!.contentsCompared], ["inconclusive", null, true]);
    assert.deepEqual(body.problems, ["the prepared disk does not hold what it held before the first sample. It differs in /usr"]);
    assert.match(formatPrepared(report), /What it holds HAS CHANGED/);
    assert.deepEqual(await inventory(cluster.client), []);
  });

  for (const [when, samples] of [["before", 0], ["after", 2]] as const) {
    test(`is not said to be compared when it could not be read ${when} the samples`, async (t) => {
      const root = await folder(t);
      const { cluster, source } = await prepared(t, { compareContents: true, files: (machine) => (machine.endsWith(when) ? join(root, "nowhere") : root) });
      const { body, evidence, report } = await run(source, { pairs: 1 });
      assert.deepEqual([body.outcome, evidence.samples.length, evidence.inspection?.contentsCompared ?? false], ["inconclusive", samples, false]);
      assert.match(body.problems.join(), when === "before" ? /what the prepared disk holds could not be read, so nothing was measured/ : /could not be read again, so it was not compared/);
      assert.doesNotMatch(formatPrepared(report), /What it holds (is|HAS)/);
      assert.deepEqual(await inventory(cluster.client), []);
    });
  }
});

test("an answer about the disk counts only when it is whole, the only one, and to what was asked", async () => {
  const parts = { "/usr": "a".repeat(64) };
  const whole = { files: 1, bytes: 3, parts };
  const released: string[] = [];
  const asked = async (answer: (nonce: string) => string, { code = 0, left = [] as { id: string; why: string }[] } = {}) =>
    await contentsBy({
      boot: async (name: string) => ({ name }),
      exec: async (_: unknown, command: string[]) => ({ code, stdout: answer(command[4]!), stderr: "", timedOut: false }),
      release: async (name: string) => (released.push(name), { removed: [], left }),
    } as never, "image", "reader", 1000);
  const line = (nonce: string, said: unknown) => `FORKLAB-CONTENTS ${nonce} ${JSON.stringify(said)}\n`;
  const { ms, ...found } = await asked((nonce) => `a word of the image\n${line(nonce.replace(/./g, "0"), { ...whole, files: 9 })}${line(nonce, whole)}`);
  assert.deepEqual([found, ms >= 0], [whole, true]);
  const unusable: [string, (nonce: string) => string][] = [
    ["none", () => ""], ["to another question", (nonce) => line(nonce.replace(/./g, "0"), whole)], ["two", (nonce) => line(nonce, whole).repeat(2)], ["cut off", (nonce) => line(nonce, whole).slice(0, -20)],
    ["no files", (nonce) => line(nonce, { ...whole, files: 0 })], ["no digest", (nonce) => line(nonce, { ...whole, parts: { "/usr": "same" } })], ["no parts", (nonce) => line(nonce, { ...whole, parts: null })],
  ];
  for (const [what, answer] of unusable) await assert.rejects(asked(answer), /gave no answer that can be used/, what);
  await assert.rejects(asked((nonce) => line(nonce, whole), { code: 1 }), /reading what reader booted from/);
  await assert.rejects(asked((nonce) => line(nonce, whole), { left: [{ id: "m1", why: "it is held" }] }), /could not be removed: it is held/);
  assert.equal(released.length, 1 + unusable.length + 2);
});

test("the reader finds a change in content, name, kind, rights or link, and none in a time or in what every boot writes anew", async (t) => {
  const root = await temporary(t);
  for (const name of ["usr/lib", "etc", "var"]) await mkdir(join(root, name), { recursive: true });
  const [file, link] = [join(root, "usr/lib/a.js"), join(root, "usr/link")];
  await Promise.all([writeFile(file, "one"), symlink("a", link), writeFile(join(root, "usr/lib/b"), "")]);
  const read = (...before: string[]) => {
    const line = execFileSync(process.execPath, [...before, "-e", READER, "--", "n1", root, ...NOT_READ], { encoding: "utf8" });
    return JSON.parse(line.slice("FORKLAB-CONTENTS n1 ".length));
  };
  const first = read();
  assert.deepEqual([first.files, first.bytes, Object.keys(first.parts)], [2, 3, ["/etc", "/usr"]]);
  utimesSync(file, 1, 1);
  await writeFile(join(root, "etc/hosts"), "another");
  await writeFile(join(root, "var/log"), "another");
  assert.deepEqual(read(), first);
  // Nor in the order in which a file system names what a folder has.
  const backwards = join(await temporary(t), "backwards.cjs");
  await writeFile(backwards, 'const fs = require("node:fs"); const { readdirSync } = fs; fs.readdirSync = (...given) => readdirSync(...given).reverse();');
  assert.deepEqual(read("--require", backwards), first);
  const emptied = join(root, "usr/empty");
  mkdirSync(emptied);
  chmodSync(emptied, 0o755);
  // What stands before what is in `b`, as the reader has it.
  const { mode, uid, gid } = lstatSync(join(root, "usr/lib/b"));
  const heading = `${JSON.stringify([Buffer.from("/usr/lib/b").toString("hex"), "file", mode, uid, gid, 0])}\n`;
  const changes: [string, () => void, () => void][] = [
    ["content of the same length", () => writeFileSync(file, "two"), () => writeFileSync(file, "one")],
    ["rights", () => chmodSync(file, 0o755), () => chmodSync(file, 0o644)],
    ["name", () => renameSync(file, `${file}x`), () => renameSync(`${file}x`, file)],
    ["link", () => (unlinkSync(link), symlinkSync("b", link)), () => (unlinkSync(link), symlinkSync("a", link))],
    ["kind", () => (unlinkSync(link), writeFileSync(link, "a")), () => (unlinkSync(link), symlinkSync("a", link))],
    ["an empty folder that is an empty file", () => (rmdirSync(emptied), writeFileSync(emptied, ""), chmodSync(emptied, 0o755)), () => (unlinkSync(emptied), mkdirSync(emptied), chmodSync(emptied, 0o755))],
    ["a file that went into the one before it", () => (unlinkSync(join(root, "usr/lib/b")), writeFileSync(file, `one${heading}`)), () => (writeFileSync(file, "one"), writeFileSync(join(root, "usr/lib/b"), ""))],
    ["one more", () => writeFileSync(join(root, "usr/lib/c"), ""), () => unlinkSync(join(root, "usr/lib/c"))],
    // Where one file ends and the next begins is part of it.
    ["a byte that moved on", () => (writeFileSync(file, "on"), writeFileSync(join(root, "usr/lib/b"), "e")), () => (writeFileSync(file, "one"), writeFileSync(join(root, "usr/lib/b"), ""))],
  ];
  chmodSync(file, 0o644);
  const before = read();
  for (const [what, change, back] of changes) {
    change();
    const { parts } = read();
    assert.deepEqual([parts["/etc"] === before.parts["/etc"], parts["/usr"] === before.parts["/usr"]], [true, false], what);
    assert.match(changedParts(before, { ...before, parts })!, /It differs in \/usr$/);
    back();
    assert.equal(changedParts(before, { ...before, parts: read().parts }), null, what);
  }
  assert.match(changedParts(before, { ...before, parts: { "/etc": before.parts["/etc"], "/new": "x" } })!, /differs in \/new, \/usr$/);
});

test("the reader starts at a real slash, not an empty pathname, without reading the host", async (t) => {
  const root = await temporary(t);
  await mkdir(join(root, "usr"));
  await writeFile(join(root, "usr/a"), "abc");
  const preload = join(await temporary(t), "isolated-root.cjs");
  await writeFile(preload, `
    const fs = require("node:fs");
    const root = Buffer.from(${JSON.stringify(root)});
    // The guest root is represented by a disposable directory. An empty path is invalid just as on Linux.
    for (const name of ["lstatSync", "readdirSync", "readlinkSync", "openSync"]) {
      const original = fs[name];
      fs[name] = (path, ...args) => {
        const bytes = Buffer.from(path);
        if (bytes[0] !== 47) throw new Error("not an absolute pathname");
        return original(Buffer.concat([root, bytes]), ...args);
      };
    }
  `);
  const answer = (args: string[]) => JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8" }).slice("FORKLAB-CONTENTS slash ".length));
  const inside = answer(["-e", READER, "--", "slash", root, ...NOT_READ]);
  const fromRoot = answer(["--require", preload, "-e", READER, "--", "slash", "/", ...NOT_READ]);
  assert.deepEqual(fromRoot, inside);
  assert.deepEqual([fromRoot.files, fromRoot.bytes, Object.keys(fromRoot.parts)], [1, 3, ["/usr"]]);
});

test("what a run saw of its disks is summed up, and what was not said of all of them is said to be unknown", () => {
  const tally = new StorageTally();
  const disk = (id: string, ownBytes: number | null, pinned: { on: number; workers: number } | null = null): StorageSeen =>
    ({ kind: "disk", moment: "ready", id, name: id, sizeBytes: 2 ** 30, ownBytes, frozen: false, from: null, architecture: null, doubtful: null, pinned });
  const drive = (readBytes: number | null, writtenBytes: number | null): StorageSeen => ({ kind: "machine", moment: "removal", id: `m${readBytes}`, name: "m", worker: null, drives: [{ disk: "a", boot: true, readBytes, writtenBytes }] });
  assert.deepEqual([tally.summary().disks, tally.summary().copies, tally.summary().drives], [{ seen: 0, logicalBytes: 0, ownBytes: null }, null, { seen: 0, readBytes: null, writtenBytes: null }]);
  tally.seen(disk("a", 0));
  tally.seen(disk("a", 4096));
  tally.seen(disk("b", 100, { on: 1, workers: 2 }));
  tally.seen(drive(10, 20));
  for (const [operation, ms] of [["x.disk-copy", 5], ["y.pristine-copy", 1], ["z.image-disk", 900], ["p.capture", 7], ["p.ready", 9], ["x.start", 3]] as const) tally.timed({ operation, ms });
  assert.deepEqual(tally.summary(), {
    copies: { count: 2, least: 1, median: null, most: 5 }, captures: { count: 1, least: 7, median: null, most: 7 }, pointsReady: { count: 1, least: 9, median: null, most: 9 },
    disks: { seen: 2, logicalBytes: 2 ** 31, ownBytes: 4196 }, points: { seen: 0, memoryBytes: 0 }, drives: { seen: 1, readBytes: 10, writtenBytes: 20 }, pinned: { whole: 0, partly: 1 },
    physicalBytes: null, operationsPerSecond: null, latencyMs: null,
  });
  assert.match(formatStorage(tally.summary()).join("\n"), /of their own the disks have 0\.0 MiB, by the cluster's word\n[^]*not known: disk operations a second, latency, room on any NVMe$/);
  // One that nothing was said of, and the sum is no sum any more.
  tally.seen(disk("c", null));
  tally.seen(drive(null, 5));
  for (const ms of [2, 3, 4]) tally.timed({ operation: "w.disk-copy", ms });
  const { disks, drives, copies } = tally.summary();
  assert.deepEqual([disks.ownBytes, drives.readBytes, drives.writtenBytes, copies], [null, null, 25, { count: 5, least: 1, median: 3, most: 5 }]);
  assert.match(formatStorage(tally.summary()).join("\n"), /not known: what the copies cost in storage, what machines read and wrote, disk operations a second/);
  assert.doesNotMatch(formatStorage(tally.summary()).join("\n"), /of their own|machines read [\d.]+/);
});
