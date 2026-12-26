import type { ProviderInfo } from "../providers/provider.ts";
import { ARMS, STAGES, type Arm, type Sample, type Stage } from "./sample.ts";
import { distributionOf, MEDIAN_FROM, medianOf, type Distribution } from "./statistics.ts";

/** One arm at one length of the warm-up. Only pairs in which both samples count. */
export interface Summary {
  readonly workload: number | null;
  readonly arm: Arm;
  readonly total: Distribution;
  /** One value for each time the stage was gone through, so stages of a replay have more values than samples. */
  readonly stages: Readonly<Partial<Record<Stage, Distribution>>>;
  /** Single operations inside the stages, such as making a disk from the image, where the provider measures them. */
  readonly operations: Readonly<Record<string, Distribution>>;
  readonly mostMachinesAtOnce: number;
}

export interface Comparison {
  /** Why the arms are not compared, or null. */
  readonly withheld: string | null;
  readonly workloads: readonly {
    readonly workload: number | null;
    readonly pairs: number;
    readonly medianForkMs: number;
    readonly medianRestartMs: number;
    /** Above 1, restarting took longer here. */
    readonly restartOverFork: number;
    readonly pairsWonByFork: number;
  }[];
}

const sizesOf = (samples: readonly Sample[]) => [...new Set(samples.map(({ workload }) => workload))];

/** Samples whose partner in the pair counts too. A lone one would tilt the comparison towards whoever finished. */
export function countingOf(samples: readonly Sample[]): Sample[] {
  const counts = (sample: Sample) => sample.problem === null;
  return samples.filter(
    (sample) => counts(sample) && samples.some((other) => counts(other) && other.arm !== sample.arm && other.pair === sample.pair && other.workload === sample.workload),
  );
}

export function summarize(samples: readonly Sample[]): Summary[] {
  const counting = countingOf(samples);
  return sizesOf(counting).flatMap((workload) =>
    ARMS.map((arm): Summary => {
      const own = counting.filter((sample) => sample.workload === workload && sample.arm === arm);
      const valuesOf = (stage: Stage) => own.flatMap(({ ms, replays }) => [ms[stage], ...replays.map((each) => each.ms[stage])]).filter((value) => value !== undefined);
      const operations = new Map<string, number[]>();
      for (const { operation, ms } of own.flatMap((sample) => sample.operations)) {
        const kind = operation.slice(operation.lastIndexOf(".") + 1);
        operations.set(kind, [...(operations.get(kind) ?? []), ms]);
      }
      return {
        workload,
        arm,
        total: distributionOf(own.map(({ totalMs }) => totalMs))!,
        stages: Object.fromEntries(STAGES.map((stage) => [stage, distributionOf(valuesOf(stage))]).filter(([, found]) => found !== null)),
        operations: Object.fromEntries([...operations].map(([kind, values]) => [kind, distributionOf(values)!])),
        mostMachinesAtOnce: Math.max(...own.map((sample) => sample.mostMachinesAtOnce)),
      };
    }),
  );
}

export interface Comparable {
  readonly provider: ProviderInfo;
  readonly forks: "memory" | "rebuilt";
  readonly outcome: "measured" | "inconclusive";
  readonly settings: { readonly pairs: number };
  readonly plans: readonly { readonly workload: number | null }[];
}

/**
 * What keeps these samples from being the pairs that were asked for: each arm once in every pair, at every length of the
 * warm-up, and one of the two first. `lacking` is what an early end leaves behind. `odd` no run leaves behind, however it ends.
 */
export function brokenPairs(samples: readonly Sample[], { settings, plans }: Pick<Comparable, "settings" | "plans">): { readonly lacking: string | null; readonly odd: string | null } {
  const placeOf = ({ workload, pair, arm }: Pick<Sample, "workload" | "pair" | "arm">) => `the ${arm} arm of pair ${pair}${workload === null ? "" : ` at ${workload}`}`;
  const wanted = new Set(plans.flatMap(({ workload }) => Array.from({ length: settings.pairs }, (_, index) => ARMS.map((arm) => placeOf({ workload, pair: index + 1, arm }))).flat()));
  const [counting, places] = [countingOf(samples), samples.map(placeOf)];
  const twice = places.find((place, index) => places.indexOf(place) !== index);
  const unasked = places.find((place) => !wanted.has(place));
  const noFirst = counting.find(({ arm, first, pair, workload }) => arm === "fork" && counting.some((other) => other.arm === "restart" && other.pair === pair && other.workload === workload && other.first === first));
  const [asked, whole] = [wanted.size / 2, counting.length / 2];
  return {
    lacking: whole < asked ? `only ${whole} of ${asked} pairs are whole` : null,
    odd: twice !== undefined ? `${twice} is there more than once` : unasked !== undefined ? `${unasked} was not asked for` : noFirst !== undefined ? `pair ${noFirst.pair} does not say which arm went first` : null,
  };
}

/** Puts the arms side by side, but only where a fork is one: on a cluster that was shown to capture memory. */
export function compare(samples: readonly Sample[], { provider, forks, outcome, settings, plans }: Comparable): Comparison {
  const withhold = (withheld: string): Comparison => ({ withheld, workloads: [] });
  if (provider.kind === "mock" || forks === "rebuilt") {
    return withhold("on MOCK a fork is a new process that is warmed up again, so both arms do the same work. These times check the benchmark itself and say nothing about forks");
  }
  if (!provider.live) return withhold("these are simulated machines, so their times are those of the simulation");
  if (!provider.capturesMemory) return withhold("nothing has shown that forks carry memory on this cluster");
  if (outcome !== "measured") return withhold("the benchmark is inconclusive");
  if (settings.pairs < MEDIAN_FROM) return withhold(`it takes at least ${MEDIAN_FROM} pairs, and there are ${settings.pairs}`);
  // Counted here, and not taken on trust from an outcome that says it was all measured.
  const { odd, lacking } = brokenPairs(samples, { settings, plans });
  if (odd !== null || lacking !== null) return withhold((odd ?? lacking)!);
  return {
    withheld: null,
    workloads: sizesOf(samples).map((workload) => {
      const totals = (arm: Arm) => samples.filter((sample) => sample.workload === workload && sample.arm === arm).sort((a, b) => a.pair - b.pair).map(({ totalMs }) => totalMs);
      const [fork, restart] = [totals("fork"), totals("restart")];
      const [medianForkMs, medianRestartMs] = [medianOf(fork)!, medianOf(restart)!];
      return {
        workload,
        pairs: fork.length,
        medianForkMs,
        medianRestartMs,
        restartOverFork: Math.round((medianRestartMs / medianForkMs) * 100) / 100,
        pairsWonByFork: fork.filter((ms, index) => ms < restart[index]!).length,
      };
    }),
  };
}
