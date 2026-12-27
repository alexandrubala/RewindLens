import { Dependencies, type Selection, type TraceEvent } from "./trace.ts";

/**
 * What one replay showed.
 *
 * - `reproduces`: the failure as it was declared, down to its subject and extent, whatever else broke.
 * - `clean`: the replay ran through and every invariant held.
 * - `other-failure`: it ran through and something else broke. Neither the failure looked for, nor clean.
 * - `invalid`: this order of events cannot happen, by its dependencies or because an event had nothing to act on.
 * - `inconclusive`: nothing was learned: the infrastructure failed, the application threw, or runs disagreed.
 */
export type Verdict = "reproduces" | "clean" | "other-failure" | "invalid" | "inconclusive";

export interface Attempt {
  readonly verdict: Verdict;
  /** Digest of what was observed. Equal selections have to give equal ones, or the replay is not deterministic. */
  readonly fingerprint: string | null;
  readonly reason: string | null;
}

export type Phase = "baseline" | "confirm" | "reduce" | "recheck" | "exact";

/**
 * What a claim about shorter traces rests on.
 *
 * - `strict`: every one of them needs as many agreeing replays as the witness does. Then a trace that fails only now and then
 *   shows itself as one whose replays disagree, unless they happen to agree: that is no proof, and no probability is claimed.
 * - `legacy`: one replay each, as up to version 6. It is there so that a report from then can be made again to the same digest,
 *   and for nothing else: one replay cannot disagree with itself.
 */
export type Confidence = "strict" | "legacy";

/** Replays exactly these events on a fresh branch. May reject; that counts as inconclusive, and never as a finding. */
export type Evaluate = (events: readonly string[], context: { readonly phase: Phase; readonly signal: AbortSignal }) => Promise<Attempt>;

export interface SearchOptions {
  readonly events: readonly TraceEvent[];
  readonly evaluate: Evaluate;
  /** Replays at once, 1 to 4. Changes how long the search takes, and never what it finds, also not when the budget runs out. */
  readonly concurrency: number;
  /**
   * Most replays in all, repeats included. They are set aside in one order that follows from the trace alone: for four
   * questions at a time, however many are asked at once. So with less at once some of them may stay unused.
   */
  readonly maxRuns: number;
  readonly maxMs: number;
  /** Trips when `maxMs` are over, for a search that is one part of what has that much time. Else they begin with the search. */
  readonly outOfTime?: AbortSignal;
  /** Agreeing replays behind each verdict that a claim rests on: the captured state alone, the full trace, the witness, each deletion, and, when it is strict, each shorter trace. */
  readonly confirmRuns?: number;
  /** Strict unless it says otherwise. It changes nothing without `exact`. */
  readonly confidence?: Confidence;
  /** How often an inconclusive replay is tried again before it is taken as the answer. */
  readonly retries?: number;
  /** Also tries every shorter admissible trace, shortest first. */
  readonly exact?: boolean;
  readonly signal?: AbortSignal;
  readonly onReduced?: (reduction: Reduction) => void;
}

export interface Reduction {
  readonly by: "subset" | "complement" | "deletion" | "exact";
  readonly from: number;
  readonly to: readonly string[];
}

export interface Deletion {
  readonly event: string;
  /** The event, and whatever depended on it. */
  readonly removed: readonly string[];
  readonly kept: readonly string[];
  readonly verdict: Verdict;
  readonly runs: number;
  readonly reason: string | null;
}

/** The traces of one length that can happen, and how many of them were shown not to give the failure. */
export interface Length {
  readonly events: number;
  readonly admissible: number;
  /** By `confirmRuns` replays each, which agreed on the verdict and on what was observed. */
  readonly ruledOut: number;
}

export interface ExactResult {
  /** Every admissible trace of up to this many events was replayed and gave an answer. -1 when not even the empty one. */
  readonly exhaustedThrough: number;
  readonly evaluated: number;
  readonly inadmissible: number;
  /** Shorter traces that gave no answer. One is enough to rule out a claim. */
  readonly unresolved: readonly (readonly string[])[];
  readonly globalMinimum: boolean;
  /** Only of a strict search: every length below the witness that was begun, shortest first. */
  readonly lengths?: readonly Length[];
  /** Only of a strict search: why each of `unresolved` has no answer, in the same order. */
  readonly missing?: readonly string[];
}

export interface SearchResult {
  /** The full trace gave the declared failure every time, and the captured state alone did not. */
  readonly confirmed: boolean;
  /** What all replays of the full trace showed. Null when it never came to that. */
  readonly fullTrace: Verdict | null;
  /** Why there is no diagnosis. */
  readonly problem: string | null;
  readonly stopped: { readonly by: "budget" | "time" | "cancelled"; readonly why: string } | null;
  /** The shortest trace that was seen to reproduce the failure. */
  readonly witness: readonly string[] | null;
  readonly reductions: readonly Reduction[];
  readonly oneMinimal: { readonly proven: boolean; readonly missing: readonly string[]; readonly deletions: readonly Deletion[] };
  readonly exact: ExactResult | null;
  /** Replays that were made. */
  readonly runs: number;
  /** Replays that the budget was charged with. The same at any concurrency, and never fewer than were made. */
  readonly charged: number;
  /** Questions answered from memory. */
  readonly remembered: number;
}

export const MOST_CONCURRENT = 4;
/** One replay cannot disagree with itself. More than a few only take longer. */
export const CONFIRMATIONS = { least: 2, most: 5 } as const;
/** Questions that the budget is asked about together. It is the most that can run at once, so that nothing runs unpaid. */
const TOGETHER = MOST_CONCURRENT;
/** Beyond this, even listing the shorter traces takes too long. */
export const MOST_EVENTS_EXACT = 24;

class Stopped extends Error {
  readonly by: "budget" | "time" | "cancelled";
  constructor(by: Stopped["by"], why: string) {
    super(why);
    this.by = by;
  }
}

interface Answer {
  readonly verdict: Verdict;
  readonly runs: number;
  readonly reason: string | null;
  readonly disagreed: boolean;
}

/** What is known of one selection. */
interface Asked {
  /** In the order they were begun. There may be more than were looked at, when they were made ahead of the question. */
  readonly attempts: Promise<Attempt>[];
  /** Those that an answer was given from. This and `paid` are the same at any concurrency, and `attempts` is not. */
  readonly seen: Attempt[];
  /** Replays that the budget was charged with. Never fewer than there are attempts. */
  paid: number;
}

/**
 * Replays selections, remembers the answers, and keeps to the limits.
 *
 * What the budget pays for is decided apart from what is replayed when. Selections are paid for in the order in which they
 * are asked about, four together, and one that was paid for stays so, whether it was replayed yet or its turn never came.
 * So the search stops at the same question however many replays ran at once, and never makes more than it may.
 */
class Oracle {
  runs = 0;
  charged = 0;
  remembered = 0;
  phase: Phase = "baseline";
  readonly #options: SearchOptions;
  readonly #dependencies: Dependencies;
  readonly #signal: AbortSignal;
  readonly #outOfTime: AbortSignal;
  readonly #asked = new Map<string, Asked>();

  constructor(options: SearchOptions, dependencies: Dependencies) {
    this.#options = options;
    this.#dependencies = dependencies;
    this.#outOfTime = options.outOfTime ?? AbortSignal.timeout(options.maxMs);
    this.#signal = options.signal === undefined ? this.#outOfTime : AbortSignal.any([options.signal, this.#outOfTime]);
  }

  /**
   * Asks about all of them in their order, until one answer decides. At most `concurrency` are replayed at once, and those
   * ahead of the one that is looked at are waited for, so that nothing goes on behind its back.
   */
  async askAll<Result>(selections: readonly Selection[], confirmations: number, see: (answer: Answer, index: number) => Result | undefined): Promise<Result | undefined> {
    for (let start = 0; start < selections.length; start += TOGETHER) {
      const group = selections.slice(start, start + TOGETHER);
      this.#payFor(group, confirmations);
      const ahead: Promise<unknown>[] = [];
      try {
        for (const [index, selection] of group.entries()) {
          while (ahead.length < Math.min(index + this.#options.concurrency, group.length)) ahead.push(this.#replayPaid(group[ahead.length]!));
          await ahead[index];
          const result = see(await this.ask(selection, confirmations), start + index);
          if (result !== undefined) return result;
        }
      } finally {
        await Promise.all(ahead);
      }
    }
    return undefined;
  }

  /** Answers from memory when `confirmations` agreeing replays are there already, and makes up what is missing. */
  async ask(selection: Selection, confirmations = 1): Promise<Answer> {
    if (!this.#dependencies.admits(selection)) return { verdict: "invalid", runs: 0, reason: "an event it depends on is missing", disagreed: false };
    const asked = this.#of(selection);
    const known = answerOf(asked.seen);
    if (missingFor(known, confirmations) === 0) {
      this.remembered++;
      return known!;
    }
    let retries = this.#options.retries ?? 1;
    for (;;) {
      const attempt = await this.#next(selection, asked);
      asked.seen.push(attempt);
      const answer = answerOf(asked.seen)!;
      if (answer.disagreed) return answer;
      if (attempt.verdict !== "inconclusive") {
        if (answer.runs >= confirmations) return answer;
      } else if (retries-- <= 0) {
        if (answer.verdict === "inconclusive") return answer;
        const reason = `only ${answer.runs} of ${confirmations} replays gave an answer: ${attempt.reason}`;
        return { verdict: "inconclusive", runs: answer.runs, reason, disagreed: false };
      }
    }
  }

  /** Sets aside what these questions take when nothing fails, in their order, for as long as there is enough. */
  #payFor(selections: readonly Selection[], confirmations: number): void {
    for (const selection of selections) {
      if (!this.#dependencies.admits(selection)) continue;
      const asked = this.#of(selection);
      const more = asked.seen.length + missingFor(answerOf(asked.seen), confirmations) - asked.paid;
      if (more <= 0) continue;
      if (this.charged + more > this.#options.maxRuns) return;
      this.charged += more;
      asked.paid += more;
    }
  }

  /** Makes the replays of a selection that are paid for and not made yet, one after the other. What came of them, `ask` finds out. */
  async #replayPaid(selection: Selection): Promise<void> {
    if (!this.#dependencies.admits(selection)) return;
    const { attempts, paid } = this.#of(selection);
    while (attempts.length < paid) {
      const attempt = this.#replay(selection);
      attempts.push(attempt);
      if (!(await attempt.then(() => true, () => false))) return;
    }
  }

  /** The first replay that was not looked at yet, made now when it is not there. A repeat after a failure is paid for here. */
  async #next(selection: Selection, asked: Asked): Promise<Attempt> {
    const { attempts, seen } = asked;
    const index = seen.length;
    if (index >= asked.paid) {
      this.#check();
      if (this.charged >= this.#options.maxRuns) throw new Stopped("budget", `the budget of ${this.#options.maxRuns} replays is used up`);
      this.charged++;
      asked.paid++;
    }
    return await (attempts[index] ??= this.#replay(selection));
  }

  #of(selection: Selection): Asked {
    const key = selection.join();
    let asked = this.#asked.get(key);
    if (asked === undefined) this.#asked.set(key, (asked = { attempts: [], seen: [], paid: 0 }));
    return asked;
  }

  async #replay(selection: Selection): Promise<Attempt> {
    this.#check();
    this.runs++;
    try {
      const events = selection.map((event) => this.#options.events[event]!.id);
      return await this.#options.evaluate(events, { phase: this.phase, signal: this.#signal });
    } catch (error) {
      // An exception says something about the run and nothing about the trace. When it came of being told to stop, not even that.
      this.#check();
      return { verdict: "inconclusive", fingerprint: null, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  #check(): void {
    const { signal } = this.#options;
    if (signal?.aborted) throw new Stopped("cancelled", signal.reason instanceof Error ? signal.reason.message : "the search was cancelled");
    if (this.#outOfTime.aborted) throw new Stopped("time", `the limit of ${this.#options.maxMs} ms is used up`);
  }
}

/** How many more replays it takes until this is an answer, when none of them fails. A failed one is worth another try only when a claim rests on it, and replays that disagreed are not. */
function missingFor(known: Answer | undefined, confirmations: number): number {
  if (known === undefined) return confirmations;
  if (known.verdict !== "inconclusive") return Math.max(0, confirmations - known.runs);
  return known.disagreed || confirmations === 1 ? 0 : confirmations;
}

/** One answer out of all replays of a selection. Two that differ make it inconclusive for good: neither can be trusted. */
function answerOf(attempts: readonly Attempt[]): Answer | undefined {
  const told = attempts.filter(({ verdict }) => verdict !== "inconclusive");
  const first = told[0];
  if (first === undefined) {
    const last = attempts.at(-1);
    return last === undefined ? undefined : { verdict: "inconclusive", runs: attempts.length, reason: last.reason, disagreed: false };
  }
  const other = told.find(({ verdict, fingerprint }) => verdict !== first.verdict || fingerprint !== first.fingerprint);
  if (other !== undefined) {
    const how = other.verdict === first.verdict ? `were both "${first.verdict}" with different observations` : `gave "${first.verdict}" and "${other.verdict}"`;
    return { verdict: "inconclusive", runs: told.length, reason: `not deterministic: two replays of the same events ${how}`, disagreed: true };
  }
  return { verdict: first.verdict, runs: told.length, reason: first.reason, disagreed: false };
}

/**
 * Finds a short part of the trace that still gives the failure, by delta debugging that respects dependencies, and then
 * says what it can prove about it and no more. Knows nothing of applications, machines or invariants.
 */
export async function search(options: SearchOptions): Promise<SearchResult> {
  const { events, concurrency, confirmRuns = CONFIRMATIONS.least, confidence = "strict" } = options;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MOST_CONCURRENT) throw new RangeError(`concurrency must be 1 to ${MOST_CONCURRENT}`);
  if (!Number.isInteger(confirmRuns) || confirmRuns < CONFIRMATIONS.least || confirmRuns > CONFIRMATIONS.most) throw new RangeError(`confirmRuns must be ${CONFIRMATIONS.least} to ${CONFIRMATIONS.most}`);
  if (options.exact && events.length > MOST_EVENTS_EXACT) throw new RangeError(`exact search takes at most ${MOST_EVENTS_EXACT} events`);
  const dependencies = new Dependencies(events);
  const oracle = new Oracle(options, dependencies);
  const idsOf = (selection: Selection) => selection.map((event) => events[event]!.id);
  const keyOf = (selection: Selection) => selection.join();

  const reductions: Reduction[] = [];
  let confirmed = false;
  let fullTrace: Verdict | null = null;
  let problem: string | null = null;
  let stopped: SearchResult["stopped"] = null;
  let witness: Selection | null = null;
  let deletions: Deletion[] = [];
  let missing: string[] = ["the search did not get this far"];
  let exact: ExactResult | null = null;

  const reduceTo = (next: Selection, by: Reduction["by"]) => {
    const reduction = { by, from: witness!.length, to: idsOf(next) };
    witness = next;
    // What was shown of the longer witness says nothing about this one.
    deletions = [];
    missing = ["the search ended before every deletion of this witness was replayed"];
    reductions.push(reduction);
    options.onReduced?.(reduction);
  };

  const firstReproducing = async (current: Selection, wanted: readonly Selection[]): Promise<Selection | undefined> => {
    const seen = new Set<string>();
    const selections = wanted.filter((selection) => {
      const isNew = selection.length < current.length && !seen.has(keyOf(selection));
      seen.add(keyOf(selection));
      return isNew;
    });
    return await oracle.askAll(selections, 1, ({ verdict }, index) => (verdict === "reproduces" ? selections[index]! : undefined));
  };

  /** Zeller's ddmin. A chunk is tried with what it needs, and removed with what needs it, so nothing impossible is tried. */
  const reduce = async (): Promise<void> => {
    oracle.phase = "reduce";
    let parts = 2;
    while (witness!.length >= 2) {
      const current = witness!;
      const chunks = split(current, parts);
      const subset = await firstReproducing(current, chunks.map((chunk) => dependencies.withNeeds(chunk)));
      if (subset !== undefined) {
        reduceTo(subset, "subset");
        parts = 2;
        continue;
      }
      const complement = await firstReproducing(current, chunks.map((chunk) => dependencies.without(current, chunk)));
      if (complement !== undefined) {
        reduceTo(complement, "complement");
        parts = Math.max(2, Math.min(parts - 1, complement.length));
        continue;
      }
      if (parts >= current.length) return;
      parts = Math.min(parts * 2, current.length);
    }
  };

  /** Replays the witness and every deletion from it, whatever the reduction found. Goes on reducing if one still fails. */
  const recheck = async (): Promise<void> => {
    for (;;) {
      oracle.phase = "recheck";
      const current = witness!;
      const itself = await oracle.ask(current, confirmRuns);
      const kept = current.map((event) => dependencies.without(current, [event]));
      const found: Deletion[] = [];
      const shorter = await oracle.askAll(kept, confirmRuns, ({ verdict, runs, reason }, index) => {
        const left = new Set(kept[index]!);
        found.push({
          event: events[current[index]!]!.id,
          removed: idsOf(current.filter((event) => !left.has(event))),
          kept: idsOf(kept[index]!),
          verdict,
          runs,
          reason,
        });
        return verdict === "reproduces" ? kept[index]! : undefined;
      });
      if (shorter !== undefined) {
        reduceTo(shorter, "deletion");
        await reduce();
        continue;
      }
      deletions = found;
      missing = found.filter(({ verdict }) => verdict === "inconclusive").map(({ event, reason }) => `without ${event}: ${reason}`);
      if (itself.verdict !== "reproduces") missing.unshift(`the witness itself: ${itself.reason ?? itself.verdict}`);
      return;
    }
  };

  /** Every admissible trace shorter than the witness, shortest first. */
  const exhaust = async (): Promise<void> => {
    oracle.phase = "exact";
    let evaluated = 0;
    let inadmissible = 0;
    const unresolved: string[][] = [];
    const why: string[] = [];
    const lengths: { events: number; admissible: number; ruledOut: number }[] = [];
    let exhaustedThrough = -1;
    const progress = (globalMinimum: boolean) => {
      const more = confidence === "strict" ? { lengths: lengths.map((each) => ({ ...each })), missing: [...why] } : {};
      exact = { exhaustedThrough, evaluated, inadmissible, unresolved: [...unresolved], globalMinimum, ...more };
    };
    progress(false);
    for (let length = 0; length < witness!.length; length++) {
      const selections: Selection[] = [];
      for (const selection of selectionsOf(events.length, length)) {
        if (dependencies.admits(selection)) selections.push(selection);
        else inadmissible++;
      }
      const here = { events: length, admissible: selections.length, ruledOut: 0 };
      lengths.push(here);
      const shorter = await oracle.askAll(selections, confidence === "strict" ? confirmRuns : 1, ({ verdict, reason }, index) => {
        evaluated++;
        if (verdict === "inconclusive") {
          const kept = idsOf(selections[index]!);
          unresolved.push(kept);
          why.push(`only ${kept.join(" ") || "the captured state"}: ${reason}`);
        } else if (verdict !== "reproduces") here.ruledOut++;
        progress(false);
        return verdict === "reproduces" ? selections[index]! : undefined;
      });
      if (shorter !== undefined) {
        // Shorter lengths came first, so nothing below this one reproduces, unless something there gave no answer.
        const sound = exhaustedThrough === length - 1;
        reduceTo(shorter, "exact");
        progress(sound);
        await recheck();
        return;
      }
      if (unresolved.length === 0) exhaustedThrough = length;
      progress(false);
    }
    progress(exhaustedThrough === witness!.length - 1);
  };

  try {
    const none = await oracle.ask([], confirmRuns);
    oracle.phase = "confirm";
    const all = Array.from(events, (_, index) => index);
    if (none.verdict !== "clean") {
      problem = `the captured state alone, with no event replayed, is "${none.verdict}" and not clean${none.reason === null ? "" : `: ${none.reason}`}`;
    } else {
      const full = await oracle.ask(all, confirmRuns);
      fullTrace = full.verdict;
      if (full.verdict === "reproduces") {
        confirmed = true;
        witness = all;
        await reduce();
        await recheck();
        if (options.exact) await exhaust();
      } else {
        problem = `the full trace is "${full.verdict}" and does not give the declared failure${full.reason === null ? "" : `: ${full.reason}`}`;
      }
    }
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    stopped = { by: error.by, why: error.message };
  }

  const proven = confirmed && deletions.length === (witness as Selection | null)?.length && missing.length === 0;
  // The shortest trace of all is also 1-minimal, so without that proof the stronger claim falls as well.
  if (exact !== null) {
    const { lengths, ...found } = exact as ExactResult;
    // When a shorter one was found on the way, its own length and those above it say nothing about it.
    const below = lengths?.filter((each) => each.events < witness!.length);
    const all = below === undefined || (below.length === witness!.length && below.every(({ admissible, ruledOut }) => ruledOut === admissible));
    exact = { ...found, globalMinimum: found.globalMinimum && proven && all, ...(below === undefined ? {} : { lengths: below }) };
  }
  return {
    confirmed,
    fullTrace,
    problem,
    stopped,
    witness: witness === null ? null : idsOf(witness),
    reductions,
    oneMinimal: { proven, missing, deletions },
    exact,
    runs: oracle.runs,
    charged: oracle.charged,
    remembered: oracle.remembered,
  };
}

/** Cuts a selection into `parts` pieces of nearly equal length, in order. */
function split(selection: Selection, parts: number): Selection[] {
  return Array.from({ length: parts }, (_, part) =>
    selection.slice(Math.floor((part * selection.length) / parts), Math.floor(((part + 1) * selection.length) / parts)),
  ).filter((chunk) => chunk.length > 0);
}

/** All selections of `length` out of `size` events, in lexicographic order. */
function* selectionsOf(size: number, length: number, from = 0): Generator<Selection> {
  if (length === 0) {
    yield [];
    return;
  }
  for (let first = from; first <= size - length; first++) {
    for (const rest of selectionsOf(size, length - 1, first + 1)) yield [first, ...rest];
  }
}
