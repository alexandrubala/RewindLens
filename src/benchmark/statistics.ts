/** Fewer values than this have no median here, because one odd value would move it too far. */
export const MEDIAN_FROM = 5;
/** Below this, the 95th percentile is the largest value under another name. */
export const P95_FROM = 20;

export interface Distribution {
  readonly n: number;
  readonly min: number;
  readonly max: number;
  /** Null when there are too few values to state one. */
  readonly median: number | null;
  readonly p95: number | null;
}

/** To a tenth unless told otherwise, as for times in ms. */
export function medianOf(values: readonly number[], round: (value: number) => number = tenth): number | null {
  if (values.length < MEDIAN_FROM) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return round(sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2);
}

/** Null for no values at all. The 95th percentile is by nearest rank, so it is always a value that was measured. */
export function distributionOf(values: readonly number[]): Distribution | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    min: sorted[0]!,
    max: sorted.at(-1)!,
    median: medianOf(sorted),
    p95: sorted.length < P95_FROM ? null : sorted[Math.ceil(sorted.length * 0.95) - 1]!,
  };
}

export const tenth = (value: number): number => Math.round(value * 10) / 10;
/** For how many times one is the other. */
export const hundredth = (value: number): number => Math.round(value * 100) / 100;
