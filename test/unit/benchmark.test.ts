// The benchmark's arithmetic, on made-up numbers. Nothing here was measured.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Arm, MeasuredReplay, Sample } from "../../src/benchmark/sample.ts";
import { distributionOf, medianOf } from "../../src/benchmark/statistics.ts";
import { brokenPairs, compare, countingOf, summarize, type Comparable } from "../../src/benchmark/summary.ts";

const sample = (arm: Arm, pair: number, totalMs: number, changes: Partial<Sample> = {}): Sample => ({
  workload: 10, pair, arm, first: true, totalMs, ms: { cleanup: 1 }, sourceInstance: null, replays: [], operations: [], mostMachinesAtOnce: 1,
  cleanup: { removed: [], left: [] }, problem: null, ...changes,
});
const range = (count: number) => Array.from({ length: count }, (_, index) => index + 1);

test("no median from fewer than 5 values, no p95 from fewer than 20, and a p95 that was really measured", () => {
  assert.equal(distributionOf([]), null);
  assert.deepEqual(distributionOf([4, 2]), { n: 2, min: 2, max: 4, median: null, p95: null });
  assert.equal(medianOf([9, 1, 5, 3]), null);
  assert.equal(medianOf([9, 1, 5, 3, 100]), 5);
  assert.equal(medianOf([1, 2, 3, 4, 5, 6]), 3.5);
  assert.equal(distributionOf(range(19))!.p95, null);
  assert.equal(distributionOf(range(20))!.p95, 19);
  assert.equal(distributionOf(range(100).reverse())!.p95, 95);
});

test("a sample counts only when its partner in the pair does", () => {
  const samples = [sample("fork", 1, 10), sample("restart", 1, 20, { problem: "no room" }), sample("fork", 2, 11), sample("restart", 2, 21), sample("fork", 3, 12), sample("restart", 3, 1, { workload: 99 })];
  assert.deepEqual(countingOf(samples).map(({ pair, arm }) => [pair, arm]), [[2, "fork"], [2, "restart"]]);
  assert.deepEqual(summarize(samples).map(({ arm, total }) => [arm, total.n, total.median]), [["fork", 1, null], ["restart", 1, null]]);
});

test("stages of a replay are counted once for each replay, and operations by their kind", () => {
  const replay = (ms: MeasuredReplay["ms"]): MeasuredReplay => ({ selection: 0, verdict: "clean", reason: null, fingerprint: "f", asPlanned: true, branch: { name: "b", id: null, disk: null }, instance: null, ms, cleanup: { removed: [], left: [] } });
  const [fork] = summarize([
    sample("fork", 1, 10, { ms: { start: 5, cleanup: 1 }, replays: [replay({ fork: 2, replay: 3 }), replay({ fork: 4 })], operations: [{ operation: "fork-1.disk-copy", ms: 1 }, { operation: "fork-2.disk-copy", ms: 3 }] }),
    sample("restart", 1, 10),
  ]);
  assert.deepEqual(Object.entries(fork!.stages).map(([stage, { n, min, max }]) => [stage, n, min, max]), [["start", 1, 5, 5], ["fork", 2, 2, 4], ["replay", 1, 3, 3], ["cleanup", 1, 1, 1]]);
  assert.deepEqual(fork!.operations["disk-copy"], { n: 2, min: 1, max: 3, median: null, p95: null });
});

test("the arms are compared only for forks of memory, on a cluster, with a complete result and enough pairs", () => {
  const samples = range(5).flatMap((pair) => [sample("fork", pair, 100 * pair), sample("restart", pair, 250 + 50 * pair, { first: false })]);
  // A cluster made up for this one function. No report is written.
  const cluster: Comparable = { provider: { kind: "virtax", label: "made up", live: true, capturesMemory: true }, forks: "memory", outcome: "measured", settings: { pairs: 5 }, plans: [{ workload: 10 }] };
  assert.deepEqual(compare(samples, cluster), {
    withheld: null,
    workloads: [{ workload: 10, pairs: 5, medianForkMs: 300, medianRestartMs: 400, restartOverFork: 1.33, pairsWonByFork: 4 }],
  });
  const { provider } = cluster;
  for (const [changes, why] of [
    [{ provider: { ...provider, kind: "mock", live: false }, forks: "rebuilt" }, /on MOCK a fork is a new process that is warmed up again/],
    [{ provider: { ...provider, live: false } }, /simulated machines/],
    [{ provider: { ...provider, capturesMemory: false } }, /nothing has shown that forks carry memory/],
    [{ outcome: "inconclusive" }, /inconclusive/],
    [{ settings: { pairs: 4 } }, /at least 5 pairs, and there are 4/],
  ] as const) {
    const { withheld, workloads } = compare(samples, { ...cluster, ...changes });
    assert.match(withheld!, why);
    assert.deepEqual(workloads, []);
  }
});

test("a benchmark that says it is complete is compared only when each arm is there once in every pair", () => {
  const cluster: Comparable = { provider: { kind: "virtax", label: "made up", live: true, capturesMemory: true }, forks: "memory", outcome: "measured", settings: { pairs: 10 }, plans: [{ workload: 10 }] };
  const ten = range(10).flatMap((pair) => [sample("fork", pair, 100), sample("restart", pair, 200, { first: false })]);
  assert.equal(compare(ten, cluster).workloads[0]!.pairs, 10);
  assert.deepEqual(brokenPairs(ten, cluster), { lacking: null, odd: null });
  for (const [what, samples, why] of [
    ["three of ten pairs", ten.slice(0, 6), /^only 3 of 10 pairs are whole$/],
    ["five of ten pairs", ten.slice(0, 10), /^only 5 of 10 pairs are whole$/],
    ["no restart arm at all", ten.filter(({ arm }) => arm === "fork"), /^only 0 of 10 pairs are whole$/],
    ["one restart missing", ten.slice(0, -1), /^only 9 of 10 pairs are whole$/],
    ["one that failed", [...ten.slice(0, -1), { ...ten.at(-1)!, problem: "no room" }], /^only 9 of 10 pairs are whole$/],
    ["one pair twice, and another one missing", [...ten.slice(0, 18), ...ten.slice(0, 2)], /^the fork arm of pair 1 at 10 is there more than once$/],
    ["a pair beyond those asked for", [...ten.slice(0, 18), ...ten.slice(18).map((each) => ({ ...each, pair: 11 }))], /^the fork arm of pair 11 at 10 was not asked for$/],
    ["a warm-up that was not planned", [...ten.slice(0, 18), ...ten.slice(18).map((each) => ({ ...each, workload: 99 }))], /^the fork arm of pair 10 at 99 was not asked for$/],
    ["a pair in which both went first", [...ten.slice(0, 19), { ...ten[19]!, first: true }], /^pair 10 does not say which arm went first$/],
  ] satisfies [string, Sample[], RegExp][]) {
    const { withheld, workloads } = compare(samples, cluster);
    assert.match(withheld ?? "compared", why, what);
    assert.deepEqual(workloads, [], what);
  }
});
