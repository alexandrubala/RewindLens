import { canonicalJson } from "../core/canonical.ts";
import type { Check } from "../experiment/subject.ts";
import type { Attempt } from "./search.ts";

/** The four rehearsals of each repair. */
export const TESTS = ["witness", "recorded", "ordinary", "cleanRoom"] as const;
export type Test = (typeof TESTS)[number];
/** The three that run without a repair too. That the whole recording fails without one, the search has confirmed before anything else. */
export const CONTROLS = ["witness", "ordinary", "cleanRoom"] as const satisfies readonly Test[];
/** What is tried on an application that was started just now, without a repair and without a verdict that rests on it. */
export const FRESH_STARTS = ["strict", "lenient", "recorded"] as const;
export type FreshStart = (typeof FRESH_STARTS)[number];

export interface RehearsalResult {
  readonly pass: boolean;
  /** Whether the declared failure itself happened. Other things can be wrong without it. */
  readonly reproduces: boolean;
  readonly failedChecks: readonly Check[];
  /** Events that could not happen any more, which a repair may well cause. */
  readonly skipped: readonly string[];
  readonly error: string | null;
  /** Replays with an answer behind this, in a strict report. In any other it is one, and nothing says so. */
  readonly runs?: number;
}

/** What a replay was a rehearsal of, and what its checks found. It stands with the replay, so that a verdict can be made again from those alone. */
export interface Rehearsed {
  /** Null without a repair. */
  readonly repair: string | null;
  readonly test: Test | FreshStart;
  /** Null when nothing was judged, as on a fresh start without a repair, or when the replay gave no answer. */
  readonly failedChecks: readonly Check[] | null;
  readonly skipped: readonly string[] | null;
}

/** Everything about one replay that the next one has to show again. */
export interface Shown {
  readonly attempt: Attempt;
  readonly failedChecks: readonly Check[] | null;
  readonly skipped: readonly string[] | null;
}

/** In which way two replays of the same differ, both of which gave an answer. Null when they do not. */
export function disagreement(one: Shown, other: Shown): string | null {
  const [a, b] = [one.attempt, other.attempt];
  const differ = (x: unknown, y: unknown) => canonicalJson(x) !== canonicalJson(y);
  const how =
    a.verdict !== b.verdict ? `gave "${a.verdict}" and "${b.verdict}"`
    : differ(one.failedChecks, other.failedChecks) ? `were both "${a.verdict}" with different checks failing`
    : a.fingerprint !== b.fingerprint || differ(one.skipped, other.skipped) ? `were both "${a.verdict}" with different observations`
    : null;
  return how === null ? null : `not deterministic: two replays of the same events ${how}`;
}

/**
 * One thing shown by `times` replays, one after the other, or not shown. The first that gives no answer ends it, and so does the
 * first that differs in anything from the one before: no further replay can make that agreement. Nothing is tried again. One that
 * could not begin rejects, unless there was one before it: then that one stands alone, and shows nothing either.
 */
export async function confirmed(times: number, replayOnce: () => Promise<Shown>): Promise<Shown & { readonly runs: number }> {
  let first: Shown | undefined;
  for (let runs = 0; ; ) {
    const shown = await replayOnce().catch((error: unknown) => {
      if (runs === 0) throw error;
      return nothing(error instanceof Error ? error.message : String(error));
    });
    const { verdict, reason } = shown.attempt;
    if (verdict === "inconclusive") return { ...nothing(times === 1 ? reason : `only ${runs} of ${times} replays gave an answer: ${reason}`), runs };
    runs++;
    const how = first === undefined ? null : disagreement(first, shown);
    if (how !== null) return { ...nothing(how), runs };
    first ??= shown;
    if (runs >= times) return { ...first, runs };
  }
}
const nothing = (reason: string | null): Shown => ({ attempt: { verdict: "inconclusive", fingerprint: null, reason }, failedChecks: null, skipped: null });

export type RepairVerdict = "fixes" | "does-not-fix" | "regression" | "inconclusive";

/** What the four rehearsals say of a repair. One without an answer leaves all of it open, whatever the others showed. */
export function repairVerdict({ witness, recorded, ordinary, cleanRoom }: Readonly<Record<Test, RehearsalResult>>): RepairVerdict {
  if ([witness, recorded, ordinary, cleanRoom].some(({ error }) => error !== null)) return "inconclusive";
  if (witness.reproduces || recorded.reproduces) return "does-not-fix";
  // The failure is gone from the captured state. What else is wrong now, the repair has brought.
  if (!witness.pass || !recorded.pass || !ordinary.pass) return "regression";
  return cleanRoom.pass ? "fixes" : "does-not-fix";
}

/**
 * Whether the rehearsals fail and pass where they should without any repair. Or they would prove nothing with one. A strict diagnosis
 * wants the declared failure itself from the witness, as the search has seen it, and not just any.
 */
export function tellsApart({ witness, ordinary, cleanRoom }: Readonly<Record<(typeof CONTROLS)[number], RehearsalResult>>, strict: boolean): boolean {
  const failsAsItShould = (result: RehearsalResult) => !result.pass && result.error === null;
  return failsAsItShould(witness) && (witness.reproduces || !strict) && ordinary.pass && failsAsItShould(cleanRoom);
}
