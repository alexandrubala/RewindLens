import { ARMS, type Arm, type Sample, type Stage } from "./sample.ts";
import { hundredth, MEDIAN_FROM, medianOf, tenth } from "./statistics.ts";
import { compare, countingOf, type Comparable, type Comparison } from "./summary.ts";

/** What the samples of one arm made, all of them together. Counted from the raw samples that count, as in the summary. */
export interface ResourcesUsed {
  readonly workload: number | null;
  readonly arm: Arm;
  readonly samples: number;
  readonly replays: number;
  readonly machinesBooted: number;
  readonly warmUps: number;
  readonly pointsCaptured: number;
  /** From the point's memory, or rebuilt where the provider does that instead. */
  readonly machinesForked: number;
  /** Source machines that stayed up while others replayed. */
  readonly sourcesKept: number;
  /** From the operations, so all three are 0 where the provider measures none. */
  readonly copiesOfPreparedDisk: number;
  readonly copiesOfPointDisk: number;
  readonly disksFromImage: number;
  readonly mostMachinesAtOnce: number;
}

/**
 * The time of one arm with preparing and removing the disk in it. The arm is charged for all of that, as if it had been
 * the only one, at this length alone. Means, since shares of a sum are asked for. Null from fewer pairs than a median takes.
 */
export interface Amortized {
  readonly workload: number | null;
  readonly arm: Arm;
  readonly samples: number;
  readonly replays: number;
  readonly sharedMs: number;
  readonly samplesMs: number;
  readonly perSampleMs: number | null;
  readonly perReplayMs: number | null;
  /** The same without preparing and removing the disk. */
  readonly perReplayWithoutSharedMs: number | null;
}

export interface Pair {
  readonly pair: number;
  readonly first: Arm;
  readonly forkMs: number;
  readonly restartMs: number;
  /** Above 0, restarting took longer in this pair. */
  readonly restartMinusForkMs: number;
  readonly restartOverFork: number;
}

export interface PairedComparison {
  /** Why the arms are not compared, or null. */
  readonly withheld: string | null;
  readonly workloads: readonly (Comparison["workloads"][number] & {
    /** Every pair, in the order they were measured. */
    readonly each: readonly Pair[];
    /** Medians of what the pairs gave one by one, not differences and ratios of medians. */
    readonly medianRestartMinusForkMs: number;
    readonly medianPairedRestartOverFork: number;
    /** With the disk's preparation and removal charged in full to both arms. */
    readonly amortizedRestartOverFork: number;
  })[];
}

const groupsOf = (counting: readonly Sample[]) =>
  [...new Set(counting.map(({ workload }) => workload))].flatMap((workload) =>
    ARMS.map((arm) => ({ workload, arm, own: counting.filter((sample) => sample.workload === workload && sample.arm === arm) })).filter(({ own }) => own.length > 0),
  );

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

export function resourcesOf(samples: readonly Sample[], counting: readonly Sample[] = countingOf(samples)): ResourcesUsed[] {
  return groupsOf(counting).map(({ workload, arm, own }) => {
    const times = (stage: Stage) => own.flatMap(({ ms, replays }) => [ms, ...replays.map((each) => each.ms)]).filter((ms) => ms[stage] !== undefined).length;
    const done = (kind: string) => own.flatMap(({ operations }) => operations).filter(({ operation }) => operation.endsWith(`.${kind}`)).length;
    return {
      workload,
      arm,
      samples: own.length,
      replays: sum(own.map(({ replays }) => replays.length)),
      machinesBooted: times("start"),
      warmUps: times("warmUp"),
      pointsCaptured: times("capture"),
      machinesForked: times("fork"),
      sourcesKept: own.filter(({ sourceInstance }) => sourceInstance !== null).length,
      copiesOfPreparedDisk: done("pristine-copy"),
      copiesOfPointDisk: done("disk-copy"),
      disksFromImage: done("image-disk"),
      mostMachinesAtOnce: Math.max(...own.map((sample) => sample.mostMachinesAtOnce)),
    };
  });
}

export function amortize(samples: readonly Sample[], shared: number): Amortized[] {
  return groupsOf(countingOf(samples)).map(({ workload, arm, own }) => {
    const sharedMs = tenth(shared);
    const samplesMs = tenth(sum(own.map(({ totalMs }) => totalMs)));
    const replays = sum(own.map((sample) => sample.replays.length));
    const mean = (total: number, count: number) => (own.length < MEDIAN_FROM || count === 0 ? null : tenth(total / count));
    return {
      workload, arm, samples: own.length, replays, sharedMs, samplesMs,
      perSampleMs: mean(sharedMs + samplesMs, own.length),
      perReplayMs: mean(sharedMs + samplesMs, replays),
      perReplayWithoutSharedMs: mean(samplesMs, replays),
    };
  });
}

/** Only for a benchmark in which every pair that was asked for is whole. What is missing is counted here, not taken on trust. */
export function comparePairs(samples: readonly Sample[], body: Comparable & { readonly plans: readonly unknown[] }, shared: number): PairedComparison {
  const { withheld, workloads } = compare(samples, body);
  if (withheld !== null) return { withheld, workloads: [] };
  const [asked, whole] = [body.settings.pairs * body.plans.length, countingOf(samples).length / 2];
  if (whole !== asked || samples.length !== asked * 2) return { withheld: `only ${whole} of ${asked} pairs are whole`, workloads: [] };
  const amortized = amortize(samples, shared);
  return {
    withheld: null,
    workloads: workloads.map((found) => {
      const own = samples.filter(({ workload }) => workload === found.workload);
      const each = own.filter(({ arm }) => arm === "fork").sort((a, b) => a.pair - b.pair).map((fork): Pair => {
        const restart = own.find(({ arm, pair }) => arm === "restart" && pair === fork.pair)!;
        return {
          pair: fork.pair,
          first: fork.first ? "fork" : "restart",
          forkMs: fork.totalMs,
          restartMs: restart.totalMs,
          restartMinusForkMs: tenth(restart.totalMs - fork.totalMs),
          restartOverFork: hundredth(restart.totalMs / fork.totalMs),
        };
      });
      const perSample = (arm: Arm) => amortized.find((one) => one.workload === found.workload && one.arm === arm)!.perSampleMs!;
      return {
        ...found,
        each,
        medianRestartMinusForkMs: medianOf(each.map(({ restartMinusForkMs }) => restartMinusForkMs))!,
        medianPairedRestartOverFork: medianOf(each.map(({ forkMs, restartMs }) => restartMs / forkMs), hundredth)!,
        amortizedRestartOverFork: hundredth(perSample("restart") / perSample("fork")),
      };
    }),
  };
}
