import type { CleanupReceipt } from "../providers/provider.ts";
import type { Timing } from "../providers/virtax/virtax-run.ts";
import type { Verdict } from "../causal/search.ts";

/**
 * `fork`: warm one machine up, capture it once, and replay every selection on a fork of that point.
 * `restart`: for every selection, start a new machine, warm it up again to the same state, and replay there.
 */
export type Arm = "fork" | "restart";
export const ARMS: readonly Arm[] = ["fork", "restart"];

/** What the time of a sample goes to. `warmUp` is once in one arm, and once for each replay in the other. */
export const STAGES = ["start", "warmUp", "capture", "fork", "replay", "release", "cleanup"] as const;
export type Stage = (typeof STAGES)[number];

export interface MeasuredReplay {
  /** Which selection of the plan. */
  readonly selection: number;
  readonly verdict: Verdict;
  readonly reason: string | null;
  readonly fingerprint: string | null;
  /** Whether verdict and observation are those of the diagnosis. */
  readonly asPlanned: boolean;
  readonly branch: { readonly name: string; readonly id: string | null; readonly disk: string | null };
  readonly instance: string | null;
  readonly ms: Readonly<Partial<Record<Stage, number>>>;
  readonly cleanup: CleanupReceipt;
}

/** One arm, once, from nothing to every selection answered and everything removed. */
export interface Sample {
  readonly workload: number | null;
  readonly pair: number;
  readonly arm: Arm;
  /** Whether this arm went first in its pair. */
  readonly first: boolean;
  /** By the clock on the wall, setup and cleanup included. */
  readonly totalMs: number;
  /** What was done once for the whole sample. */
  readonly ms: Readonly<Partial<Record<Stage, number>>>;
  readonly sourceInstance: string | null;
  readonly replays: readonly MeasuredReplay[];
  readonly operations: readonly Timing[];
  readonly mostMachinesAtOnce: number;
  readonly cleanup: CleanupReceipt;
  /** Why it does not count, or null. */
  readonly problem: string | null;
}
