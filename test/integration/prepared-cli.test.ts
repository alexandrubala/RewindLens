// `benchmark --boot pristine` as a user runs it: on MOCK, on a SIMULATED cluster behind the same command, and refused.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { PreparedBenchmarkReport } from "../../src/benchmark/prepared-report.ts";
import { sealBenchmark } from "../../src/benchmark/report.ts";
import { DEFAULT_IMAGE, settingsFrom } from "../../src/live/settings.ts";
import { sealSmoke } from "../../src/live/smoke.ts";
import { ROOT, temporary } from "../support/index.ts";
import { simulatedCluster, smokeOn } from "../support/simulated-cluster.ts";

const CLUSTER = { VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: "canary-key-that-must-not-show", VIRTAX_PLAINTEXT: "loopback" };

const cli = (args: readonly string[], env: Record<string, string> = {}, before: readonly string[] = []) => {
  const { VIRTAX_API: _api, VIRTAX_API_KEY: _key, ...rest } = process.env;
  return new Promise<{ code: number; output: string }>((resolve) =>
    execFile(process.execPath, [...before, join(ROOT, "src/cli.ts"), ...args], { cwd: ROOT, env: { ...rest, ...env }, maxBuffer: 2 ** 26 }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), output: stdout + stderr })),
  );
};
const reportIn = (output: string) => join(ROOT, /Report +(\S+benchmark\.json)/.exec(output)![1]!);
const read = async (path: string) => JSON.parse(await readFile(path, "utf8")) as PreparedBenchmarkReport;

/** Evidence that would be accepted for this address. Made up from a simulated run, and kept in a temporary file. */
async function madeUpProof(t: TestContext): Promise<string> {
  const { body } = await smokeOn(await simulatedCluster(t));
  const path = join(await temporary(t), "made-up.json");
  await writeFile(path, JSON.stringify(sealSmoke({ ...body, cluster: { build: "made-up", live: true }, client: { ...body.client, apiSha256: settingsFrom(CLUSTER).apiSha256 } })));
  return path;
}

/** The command on a cluster that is simulated inside it. What it writes is removed, since it names the made-up proof. */
async function onSimulated(t: TestContext, proof: string, args: readonly string[], env: Record<string, string> = {}) {
  const ran = await cli(["benchmark", "--boot", "pristine", "--provider", "virtax", "--proof", proof, ...args], { ...CLUSTER, SIMULATED_ROLE: "cli", ...env }, ["--import", join(ROOT, "test/support/simulated-live.ts")]);
  const path = reportIn(ran.output);
  t.after(() => rm(dirname(path), { recursive: true, force: true }));
  const events = (await readFile(join(dirname(path), "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  return { ...ran, path, report: await read(path), events };
}

describe("benchmark --boot pristine", () => {
  test("on MOCK it says that there is no disk, and verify works every figure out again", async (t) => {
    const { code, output } = await cli(["benchmark", "--boot", "pristine", "--pairs", "2", "--workload", "10", "--parallel", "3"]);
    assert.equal(code, 0, output);
    assert.match(output, /RewindLens benchmark on a prepared disk, NOT LIVE\nProvider +MOCK/);
    assert.match(output, /Boot disk +none\. There are no disks here/);
    assert.match(output, /forks rebuilt/);
    assert.match(output, /Comparison +withheld: on MOCK/);
    assert.doesNotMatch(output, /from memory|times as long/);
    const path = reportIn(output);
    const report = await read(path);
    assert.deepEqual([report.body.schema, report.body.provider.live, report.body.bootDisk, report.body.holds, report.evidence.samples.length], ["rewind.prepared-benchmark/1", false, null, null, 4]);

    const same = await cli(["verify", dirname(path)]);
    assert.equal(same.code, 0, same.output);
    assert.match(same.output, /figures follow from the 4 samples/);

    const copy = join(await temporary(t), "benchmark.json");
    const { evidence } = report;
    const forgeries: Record<string, object> = {
      preparation: { preparation: { ...evidence.preparation, ms: evidence.preparation.ms + 1000 } },
      "a mean": { amortized: evidence.amortized.map((each) => ({ ...each, perReplayMs: 1 })) },
      resources: { resources: evidence.resources.map((each) => ({ ...each, disksFromImage: 9 })) },
      "a comparison": { comparison: { withheld: null, workloads: [] } },
    };
    await writeFile(copy, JSON.stringify({ ...report, evidence: { ...evidence, ...forgeries["a mean"] } }));
    const changed = await cli(["verify", copy]);
    assert.deepEqual([changed.code, /no longer matches its digests/.test(changed.output)], [5, true]);
    // Made up and sealed again, as anyone could.
    for (const [what, forged] of Object.entries(forgeries)) {
      await writeFile(copy, JSON.stringify(sealBenchmark(report.run, report.body, { ...evidence, ...forged })));
      const found = await cli(["verify", copy]);
      assert.deepEqual([what, found.code, /do not follow from the samples/.test(found.output)], [what, 5, true]);
    }

    const page = await cli(["view", dirname(path)]);
    assert.equal(page.code, 2);
    assert.match(page.output, /on a prepared disk, and the page does not show those yet/);
    assert.equal((await cli(["publish", dirname(path)])).code, 2);
  });

  test("the same command on a SIMULATED cluster: one disk from the image, its own label, nothing left, not live", async (t) => {
    const proof = await madeUpProof(t);
    const { code, output, path, report, events } = await onSimulated(t, proof, ["--pairs", "2", "--workload", "10", "--parallel", "2", "--memory", "2048"]);
    assert.equal(code, 0, output);
    // Its machines never had to wait for room, or this would have taken minutes.
    assert.deepEqual([report.run.live!.machines, report.run.live!.data], [{ cpus: 1, memoryBytes: 2 ** 31, atOnce: 4 }, "declared-synthetic"]);
    const room = events.find(({ type }) => type === "capacity.checked").data;
    assert.deepEqual([room.machines, room.workers, room.silent, room.fits], [4, 2, 1, 4]);
    assert.match(output, /CAPTURED .*made-up data of this repository, each part by the digest it was read with/);
    assert.equal(events.find(({ type }) => type === "capture.inventory").data.given.length, 6);
    assert.doesNotMatch(output, /canary/);
    assert.match(output, /benchmark on a prepared disk, NOT LIVE/);
    assert.match(output, /Comparison +withheld: these are simulated machines/);
    const { id: runId } = report.run;
    assert.ok(output.indexOf(`labelled forklab-run=${runId}`) >= 0 && output.includes(`label of its own: forklab-run=${runId}-pristine`), output);

    const disks = events.filter(({ type, data }) => type === "resource.created" && data.type === "disk").map(({ data }) => data);
    const { disk } = report.evidence.preparation;
    assert.deepEqual([disks[0].id, disks[0].label], [disk!.id, `forklab-run=${runId}-pristine`]);
    assert.ok(disks.slice(1).every(({ id, label }) => id !== disk!.id && label === `forklab-run=${runId}`));
    // The disk is made before the first machine and removed after the last one.
    const at = (type: string) => events.map((event, index) => (event.type === type ? index : -1)).filter((index) => index >= 0);
    const machines = events.map(({ type, data }, index) => (type === "resource.created" && data.type === "machine" ? index : -1)).filter((index) => index >= 0);
    assert.ok(at("preparation.finished")[0]! < machines[0]! && machines.at(-1)! < at("prepared-disk.removed")[0]!);
    assert.ok(events.every(({ live, data }) => live === false && !String(data.operation).endsWith(".image-disk")));
    assert.deepEqual([report.body.outcome, report.body.cleanedUp, report.evidence.removal.removed], ["measured", true, [disk!.id]]);
    assert.deepEqual(report.run.image, { reference: DEFAULT_IMAGE, digest: null });
    // What it was told of its disks is summed up, and what nobody said is null there and called unknown on the screen, never 0.
    const { storage } = report.run;
    const copied = events.filter(({ type, data }) => type === "operation.timed" && /\.(disk|pristine)-copy$/.test(data.operation));
    assert.deepEqual([storage!.copies!.count, storage!.disks.seen, storage!.disks.ownBytes, storage!.drives.readBytes, storage!.physicalBytes, storage!.operationsPerSecond], [copied.length, disks.length, null, null, null, null]);
    assert.ok(copied.length > 0);
    assert.match(output, /^Storage +\d+ disks that look like [\d.]+ [GM]iB in all[^]*not known: what the copies cost in storage, what machines read and wrote, disk operations a second, latency, room on any NVMe$/m);
    // Nobody asked for more than what the cluster says of the disk.
    assert.deepEqual([report.evidence.inspection!.contentsCompared, /What it holds was not compared/.test(output)], [false, true]);
    assert.equal((await cli(["verify", path])).code, 0);
  });

  test("with --compare-disk on a SIMULATED cluster, a folder that plays the disk is read twice and compared", async (t) => {
    const folder = await temporary(t);
    await mkdir(join(folder, "usr"));
    await writeFile(join(folder, "usr/program"), "canary-content");
    const { code, output, path, report, events } = await onSimulated(t, await madeUpProof(t), ["--pairs", "1", "--workload", "10", "--compare-disk"], { SIMULATED_FILES: folder });
    assert.equal(code, 0, output);
    const { contentsCompared, contents } = report.evidence.inspection!;
    assert.deepEqual([contentsCompared, contents!.before.parts, contents!.before.files, contents!.before.bytes], [true, contents!.after!.parts, 1, 14]);
    assert.match(output, /What it holds is what it held before the first sample: 1 files with 14 bytes/);
    assert.match(output, /^READ WHOLE two machines more read every file/m);
    assert.ok(!JSON.stringify([report, events, output]).includes("canary-content"));
    const read = events.filter(({ type, data }) => type === "resource.created" && data.type === "machine" && /contents-(before|after)$/.test(data.name));
    assert.deepEqual(read.map(({ data }) => data.label), Array(2).fill(`forklab-run=${report.run.id}-pristine`));
    assert.equal((await cli(["verify", path])).code, 0);
  });

  test("on a SIMULATED cluster, a prepared disk that stays is named, and the command says so with 4", async (t) => {
    const { code, output, report } = await onSimulated(t, await madeUpProof(t), ["--pairs", "1", "--workload", "10", "--pin"], { SIMULATED_KEEPS_DISK: "pristine" });
    assert.match(output, /^PINNED {5}every worker of the cluster is asked to keep the whole prepared disk/m);
    assert.deepEqual([report.body.bootDisk!.pinned, report.evidence.preparation.disk!.pinned!.workers], [true, 2]);
    assert.equal(code, 4, output);
    assert.ok(output.includes(`NOT REMOVED  ${report.evidence.preparation.disk!.id}: the disk is held`));
    assert.deepEqual([report.body.outcome, report.body.cleanedUp], ["inconclusive", false]);
  });

  test("it takes the same proof as every other run on a cluster, and is refused before anything is made", async (t) => {
    const proof = await madeUpProof(t);
    const prepared = ["--boot", "pristine", "--provider", "virtax"];
    const refusals: [string[], RegExp, Record<string, string>?][] = [
      [["benchmark", ...prepared], /--proof <smoke\.json>/, CLUSTER],
      [["benchmark", ...prepared, "--proof", proof], /set VIRTAX_API and VIRTAX_API_KEY/],
      [["benchmark", ...prepared, "--proof", "package.json"], /no evidence of a smoke test/, CLUSTER],
      [["benchmark", ...prepared, "--proof", proof, "--image", DEFAULT_IMAGE.replace("public.ecr.aws/docker/", "docker.io/")], /made with the image/, CLUSTER],
      [["benchmark", ...prepared, "--proof", proof, "--image", "docker.io/library/node:22", "--own-image"], /none of the images that are known here/, CLUSTER],
      [["benchmark", ...prepared, "--proof", proof, "--image", "docker.io/library/node:22", "--own-data"], /--own-image/, CLUSTER],
      [["benchmark", ...prepared, "--proof", proof], /another VIRTAX_API/, { ...CLUSTER, VIRTAX_API: "127.0.0.9" }],
      [["benchmark", "--boot", "pristine", "--incident", "orders"], /mock has only Node/],
      [["benchmark", "--boot", "pristine", "--provider", "container"], /nothing to compare or to time/],
      [["benchmark", "--boot", "pristine", "--pin"], /--pin goes with --boot pristine and --provider virtax/],
      [["benchmark", "--pin", "--provider", "virtax", "--proof", proof], /--pin goes with --boot pristine/, CLUSTER],
      [["benchmark", "--boot", "pristine", "--compare-disk"], /--compare-disk goes with --boot pristine and --provider virtax/],
      [["benchmark", "--compare-disk", "--provider", "virtax", "--proof", proof], /--compare-disk goes with --boot pristine/, CLUSTER],
      [["benchmark", "--boot", "warm"], /--boot takes image or pristine, not warm/],
      [["diagnose", "--boot", "pristine"], /--boot belongs to benchmark/],
      [["reproduce", "--boot=pristine"], /--boot belongs to benchmark/],
    ];
    await Promise.all(refusals.map(async ([args, reason, env]) => {
      const { code, output } = await cli(args, env);
      assert.equal(code, 2, `${args.join(" ")}: ${output}`);
      assert.match(output, reason);
      assert.doesNotMatch(output, /canary/);
    }));
  });

  test("--boot image is the original mode", async () => {
    const [plain, named] = await Promise.all([[], ["--boot", "image"]].map((boot) => cli(["benchmark", "--pairs", "1", "--workload", "10", ...boot])));
    const [one, two] = await Promise.all([plain!, named!].map(({ output }) => read(reportIn(output))));
    assert.deepEqual([one!.body.schema, one!.digest], ["rewind.benchmark/1", two!.digest]);
  });
});
