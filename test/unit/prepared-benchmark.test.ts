// The arithmetic of a benchmark on a prepared disk, on made-up numbers. Nothing here was measured.
import assert from "node:assert/strict";
import { test } from "node:test";
import { amortize, comparePairs, resourcesOf } from "../../src/benchmark/prepared-figures.ts";
import type { Arm, MeasuredReplay, Sample } from "../../src/benchmark/sample.ts";

const NOTHING = { removed: [], left: [] };
const replay = (selection: number, ms: MeasuredReplay["ms"]): MeasuredReplay => ({ selection, verdict: "clean", reason: null, fingerprint: "f", asPlanned: true, branch: { name: "b", id: null, disk: null }, instance: null, ms, cleanup: NOTHING });
/** Two replays in each sample. */
const sample = (arm: Arm, pair: number, totalMs: number, changes: Partial<Sample> = {}): Sample => ({
  workload: 10, pair, arm, first: (pair % 2 === 1) === (arm === "fork"), totalMs,
  ms: arm === "fork" ? { start: 1, warmUp: 1, capture: 1, cleanup: 1 } : { cleanup: 1 },
  sourceInstance: arm === "fork" ? "source" : null,
  replays: [0, 1].map((selection) => replay(selection, arm === "fork" ? { fork: 1, replay: 1, release: 1 } : { start: 1, warmUp: 1, replay: 1, release: 1 })),
  operations: (arm === "fork" ? ["source.pristine-copy", "fork-1.disk-copy", "fork-2.disk-copy"] : ["restart-1.pristine-copy", "restart-2.pristine-copy"]).map((operation) => ({ operation, ms: 1 })),
  mostMachinesAtOnce: 1, cleanup: NOTHING, problem: null, ...changes,
});
// A cluster made up for these functions. No report is written.
const body = (pairs: number, plans = 1) => ({ provider: { kind: "virtax", label: "made up", live: true, capturesMemory: true }, forks: "memory", outcome: "measured", settings: { pairs }, plans: Array.from({ length: plans }, (_, index) => ({ workload: 10 * (index + 1) })) }) as const;

const FORK = [100, 200, 300, 400, 500];
const RESTART = [400, 300, 200, 900, 1000];
const five = FORK.flatMap((ms, index) => [sample("fork", index + 1, ms), sample("restart", index + 1, RESTART[index]!)]);

test("medians are of what each pair gave, and every pair is there with the arm that went first", () => {
  const { withheld, workloads } = comparePairs(five, body(5), 0);
  assert.equal(withheld, null);
  const [found] = workloads;
  assert.deepEqual(found!.each.map(({ pair, first, forkMs, restartMs, restartMinusForkMs, restartOverFork }) => [pair, first, forkMs, restartMs, restartMinusForkMs, restartOverFork]), [
    [1, "fork", 100, 400, 300, 4], [2, "restart", 200, 300, 100, 1.5], [3, "fork", 300, 200, -100, 0.67], [4, "restart", 400, 900, 500, 2.25], [5, "fork", 500, 1000, 500, 2],
  ]);
  // The median of the differences is 300. The difference of the medians, 400 and 300, would be 100.
  assert.deepEqual([found!.medianForkMs, found!.medianRestartMs, found!.medianRestartMinusForkMs], [300, 400, 300]);
  assert.deepEqual([found!.medianPairedRestartOverFork, found!.restartOverFork, found!.pairsWonByFork], [2, 1.33, 4]);
  // Whichever way round the samples are listed.
  assert.deepEqual(comparePairs(five.toReversed(), body(5), 0), { withheld, workloads });
});

test("a result that goes against forks is stated the same way", () => {
  const swapped = five.map((one) => ({ ...one, totalMs: one.arm === "fork" ? RESTART[one.pair - 1]! : FORK[one.pair - 1]! }));
  const [found] = comparePairs(swapped, body(5), 0).workloads;
  assert.deepEqual([found!.medianRestartMinusForkMs, found!.medianPairedRestartOverFork, found!.pairsWonByFork], [-300, 0.5, 1]);
});

test("nothing is compared from fewer than 5 pairs, or when one of those asked for is not whole", () => {
  const reason = (samples: Sample[], pairs: number, plans?: number) => {
    const { withheld, workloads } = comparePairs(samples, body(pairs, plans), 0);
    assert.deepEqual(workloads, []);
    return withheld!;
  };
  assert.match(reason(five.slice(0, 8), 4), /at least 5 pairs, and there are 4/);
  // Said to be complete, and it is not: the samples decide.
  assert.match(reason(five, 6), /only 5 of 6 pairs are whole/);
  assert.match(reason(five.slice(0, 9), 5), /only 4 of 5 pairs are whole/);
  assert.match(reason([...five, sample("fork", 6, 1), sample("restart", 6, 1, { problem: "no room" })], 6), /only 5 of 6 pairs are whole/);
  assert.match(reason(five, 5, 2), /only 5 of 10 pairs are whole/);
  // One measured again and left beside the first.
  assert.match(reason([...five, sample("fork", 1, 1)], 5), /the fork arm of pair 1 at 10 is there more than once/);
  // As many as were asked for, and yet one is missing where another is there twice.
  assert.match(reason([...five.slice(0, 8), ...five.slice(0, 2)], 5), /the fork arm of pair 1 at 10 is there more than once/);
  const { withheld } = comparePairs(five, { ...body(5), outcome: "inconclusive" }, 0);
  assert.match(withheld!, /inconclusive/);
});

test("preparation is charged in full to each arm, and shown apart from the rest", () => {
  const [fork, restart] = amortize(five, 1000);
  assert.deepEqual(fork, { workload: 10, arm: "fork", samples: 5, replays: 10, sharedMs: 1000, samplesMs: 1500, perSampleMs: 500, perReplayMs: 250, perReplayWithoutSharedMs: 150 });
  assert.deepEqual([restart!.samplesMs, restart!.perSampleMs, restart!.perReplayMs, restart!.perReplayWithoutSharedMs], [2800, 760, 380, 280]);
  assert.equal(comparePairs(five, body(5), 1000).workloads[0]!.amortizedRestartOverFork, 1.52);
  // The raw sums are there from the first pair on, and no mean before the fifth.
  const [short] = amortize(five.slice(0, 8), 1000);
  assert.deepEqual([short!.samples, short!.samplesMs, short!.perSampleMs, short!.perReplayMs, short!.perReplayWithoutSharedMs], [4, 1000, null, null, null]);
});

test("a sample whose partner failed is in no figure", () => {
  const samples = [...five.slice(0, 4), sample("fork", 3, 1), sample("restart", 3, 1, { problem: "no room" })];
  assert.deepEqual(amortize(samples, 0).map(({ arm, samples }) => [arm, samples]), [["fork", 2], ["restart", 2]]);
  const [fork, restart] = resourcesOf(samples);
  assert.deepEqual([fork!.machinesBooted, fork!.warmUps, fork!.machinesForked, fork!.copiesOfPreparedDisk, fork!.copiesOfPointDisk, fork!.sourcesKept], [2, 2, 4, 2, 4, 2]);
  assert.deepEqual([restart!.machinesBooted, restart!.warmUps, restart!.machinesForked, restart!.copiesOfPreparedDisk, restart!.copiesOfPointDisk, restart!.sourcesKept], [4, 4, 0, 4, 0, 0]);
});
