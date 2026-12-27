// Whole benchmarks on a prepared disk, over the SDK's protocol, on SIMULATED machines behind the vendor's fake. Nothing is
// live, and no test expects anything of a time. The fake is one for the whole process, so these run one after another.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { VirtaxError } from "virtax";
import { benchmark, type BenchmarkOptions } from "../../src/benchmark/benchmark.ts";
import { preparedBenchmark } from "../../src/benchmark/prepared.ts";
import { followsFromPrepared, formatPrepared } from "../../src/benchmark/prepared-report.ts";
import { isIntactBenchmark, sealBenchmark } from "../../src/benchmark/report.ts";
import { eventStream, type ForkLabEvent } from "../../src/experiment/events.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { PristineDisk } from "../../src/providers/virtax/pristine-disk.ts";
import type { StorageSeen } from "../../src/providers/virtax/storage.ts";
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
  /** What the cluster answers when it is asked for the pin and for how far it is. */
  readonly pinned?: (asked: number) => object;
}

/** A simulated cluster that writes down every disk made from an image or copied. */
async function prepared(t: TestContext, { provenDigest, digestOf, beforeImage, beforeCopy, neverReady, doubtful, waitMs = 10_000, pin, pinned, ...faults }: Oddities = {}) {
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
  const { source, seen, images } = await prepared(t);
  const { evidence, report, body } = await run(source, { pairs: 1 });
  assert.deepEqual(evidence.inspection, { problem: null, lookedAt: ["listed under its label", "used by nothing", "ready", "not frozen", "not in doubt", "size", "architecture", "image"], contentsCompared: false });
  assert.match(formatPrepared(report), /by what the cluster says of it\. What it holds was not compared/);
  assert.ok(!("pinned" in body.bootDisk!) && !("pinned" in evidence.preparation.disk!));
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
