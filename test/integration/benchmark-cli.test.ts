// The `benchmark` command on MOCK, `verify` on what it writes, and its refusals.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { sealBenchmark, type BenchmarkReport } from "../../src/benchmark/report.ts";
import type { Sample } from "../../src/benchmark/sample.ts";
import { compare, summarize } from "../../src/benchmark/summary.ts";
import { ROOT, temporary } from "../support/index.ts";

const cli = (args: readonly string[], env: Record<string, string> = {}) => {
  const { VIRTAX_API: _api, VIRTAX_API_KEY: _key, ...rest } = process.env;
  return new Promise<{ code: number; output: string }>((resolve) =>
    execFile(process.execPath, [join(ROOT, "src/cli.ts"), ...args], { cwd: ROOT, env: { ...rest, ...env } }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), output: stdout + stderr })),
  );
};

describe("benchmark command", { concurrency: 3 }, () => {
  test("writes raw samples and marks them as MOCK, and verify works its figures out again", async (t) => {
    const { code, output } = await cli(["benchmark", "--pairs", "1", "--workload", "10,2000", "--parallel", "3"]);
    assert.equal(code, 0, output);
    assert.match(output, /RewindLens benchmark, NOT LIVE\nProvider +MOCK/);
    assert.match(output, /Warm-up of 10 journal entries, 9 selections in both arms/);
    assert.match(output, /MEASURED, not live/);
    const path = join(ROOT, /Report +(\S+benchmark\.json)/.exec(output)![1]!);
    const report = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual([report.body.schema, report.body.provider.live, report.evidence.samples.length], ["rewind.benchmark/1", false, 4]);
    const log = (await readFile(join(dirname(path), "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(log.filter(({ type }) => type === "sample.finished").map(({ data }) => data), report.evidence.samples);
    assert.ok(log.every(({ live }) => live === false));

    const same = await cli(["verify", dirname(path)]);
    assert.equal(same.code, 0, same.output);
    assert.match(same.output, /figures follow from the 4 samples/);
    const copy = join(await temporary(t), "copy");
    await cp(dirname(path), copy, { recursive: true });
    report.evidence.comparison = { withheld: null, workloads: [{ workload: 10, pairs: 9, medianForkMs: 1, medianRestartMs: 99, restartOverFork: 99, pairsWonByFork: 9 }] };
    await writeFile(join(copy, "benchmark.json"), JSON.stringify(report));
    assert.equal((await cli(["verify", copy])).code, 5);
    // Made up and sealed again, as anyone could.
    await writeFile(join(copy, "benchmark.json"), JSON.stringify(sealBenchmark(report.run, report.body, report.evidence)));
    const forged = await cli(["verify", copy]);
    assert.equal(forged.code, 5);
    assert.match(forged.output, /do not follow from the samples/);
  });

  test("verify refuses a benchmark that says it is complete and is not, and takes an early end for what it is", async (t) => {
    const { code, output } = await cli(["benchmark", "--pairs", "2", "--workload", "10"]);
    assert.equal(code, 0, output);
    const report = JSON.parse(await readFile(join(ROOT, /Report +(\S+benchmark\.json)/.exec(output)![1]!), "utf8")) as BenchmarkReport;
    const directory = await temporary(t);
    const { samples } = report.evidence;
    assert.equal(samples.length, 4);
    const verified = async (name: string, kept: readonly Sample[], body: Partial<BenchmarkReport["body"]> = {}) => {
      // With figures that do follow from the samples that are left, and digests that fit.
      const changed = { ...report.body, ...body };
      const evidence = { ...report.evidence, samples: kept, summary: summarize(kept), comparison: compare(kept, changed) };
      const path = join(directory, `${name}.json`);
      await writeFile(path, JSON.stringify(sealBenchmark(report.run, changed, evidence)));
      return await cli(["verify", path]);
    };
    const [half, lone, twice, early] = await Promise.all([
      verified("half", samples.slice(0, 2)),
      verified("lone", samples.slice(0, 3)),
      verified("twice", [...samples.slice(0, 2), ...samples.slice(0, 2)]),
      verified("early", samples.slice(0, 2), { outcome: "inconclusive", equivalent: false, problems: ["the benchmark ran out of time"] }),
    ]);
    for (const { code: refused, output: said } of [half, lone]) {
      assert.equal(refused, 5, said);
      assert.match(said, /INCOMPLETE its samples are not the 2 pairs it was asked for: only 1 of 2 pairs are whole/);
      assert.doesNotMatch(said, /Recomputed|NaN/);
    }
    assert.equal(twice.code, 5, twice.output);
    assert.match(twice.output, /pair 1 at 10 is there more than once/);
    assert.equal(early.code, 0, early.output);
  });

  test("refuses what it cannot do, and a cluster without a proof", async () => {
    for (const [args, reason, env] of [
      [["--provider", "virtax"], /--proof <smoke\.json>/, { VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: "canary", VIRTAX_PLAINTEXT: "loopback" }],
      [["--provider", "virtax", "--proof", "/nowhere.json"], /set VIRTAX_API and VIRTAX_API_KEY/],
      [["--provider", "virtax", "--proof", "package.json"], /no evidence of a smoke test/, { VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: "canary", VIRTAX_PLAINTEXT: "loopback" }],
      [["--proof", "x.json"], /goes with --provider virtax/],
      [["--live"], /belongs to smoke/],
      [["--exact"], /--exact belongs to diagnose/],
      [["--wait", "5000"], /--wait goes with --provider virtax/],
      [["--image", "somewhere/else"], /--image goes with --provider virtax/],
      [["--pairs", "0"], /--pairs takes a whole number from 1 to 200/],
      [["--parallel", "5"], /from 1 to 4/],
      [["--workload", "10,x"], /--workload takes a whole number/],
      [["--workload", "1,2,3,4,5,6,7"], /at most 6 lengths/],
      [["--workload", "6000000"], /from 0 to 5000000/],
      [["--incident", "checkout", "--workload", "5"], /has no length to choose/],
    ] as [string[], RegExp, Record<string, string>?][]) {
      const { code, output } = await cli(["benchmark", ...args], env);
      assert.equal(code, 2, `${args.join(" ")}: ${output}`);
      assert.match(output, reason);
      assert.doesNotMatch(output, /canary/);
    }
  });

  test("the name is RewindLens wherever a user reads it", async () => {
    const [{ output: help }, metadata, lock] = await Promise.all([cli(["--help"]), readFile(join(ROOT, "package.json"), "utf8"), readFile(join(ROOT, "package-lock.json"), "utf8")]);
    assert.match(help, /^RewindLens captures/);
    assert.match(help, /benchmark \[options\]/);
    assert.doesNotMatch(help, /ForkLab|working name/);
    assert.deepEqual([JSON.parse(metadata).name, Object.keys(JSON.parse(metadata).bin), JSON.parse(lock).name, JSON.parse(lock).packages[""].name], ["rewindlens", ["rewindlens"], "rewindlens", "rewindlens"]);
    assert.match((await cli(["unheard-of"])).output, /^rewindlens: no such command/);
  });
});
