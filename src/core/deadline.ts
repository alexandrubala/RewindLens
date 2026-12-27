/** How long after its end something is still waited for that should have ended by itself. */
export const PATIENCE_MS = 5000;

export interface DeadlineOptions {
  /** How much longer than `ms` what is under way by then may take. Nothing new begins in that time. */
  readonly overtimeMs?: number;
  /** The end of what this is a part of. It holds here as well. */
  readonly within?: Deadline | undefined;
}

/**
 * One end for all of a piece of work, set when it begins. It goes by a clock that nobody can set back, and it is asked by the clock
 * as well as told by a timer, since a timer comes late where this process is busy.
 *
 * `over` is the time after which nothing new begins, and `ended` the time after which nothing goes on. What is removed in the
 * end is under neither: that has a time of its own, or the work that took longest would leave the most behind.
 */
export class Deadline {
  readonly ms: number;
  readonly #began = performance.now();
  readonly #mostMs: number;
  readonly #within: Deadline | undefined;
  readonly #over = new AbortController();
  readonly #ended = new AbortController();
  readonly #timers: NodeJS.Timeout[];
  /** Trips when nothing new may begin any more. */
  readonly over: AbortSignal;
  /** Trips when what is under way has to end, wherever it is. */
  readonly ended: AbortSignal;

  constructor(ms: number, { overtimeMs = 0, within }: DeadlineOptions = {}) {
    if (!(ms > 0) || !(overtimeMs >= 0)) throw new RangeError(`a time limit has to be longer than nothing, and not ${ms} ms`);
    this.ms = ms;
    this.#mostMs = ms + overtimeMs;
    this.#within = within;
    this.over = within === undefined ? this.#over.signal : AbortSignal.any([this.#over.signal, within.over]);
    this.ended = within === undefined ? this.#ended.signal : AbortSignal.any([this.#ended.signal, within.ended]);
    const up = () => this.#over.abort(this.#reason());
    const end = () => (up(), this.#ended.abort(this.#reason()));
    this.#timers = overtimeMs === 0 ? [setTimeout(end, ms)] : [setTimeout(up, ms), setTimeout(end, this.#mostMs)];
  }

  /** Milliseconds until nothing may go on any more. Never less than none. */
  left(): number {
    return this.ended.aborted ? 0 : Math.max(0, Math.min(this.#mostMs - (performance.now() - this.#began), this.#within?.left() ?? Infinity));
  }

  isOver(): boolean {
    if (!this.over.aborted && performance.now() - this.#began >= this.ms) this.#over.abort(this.#reason());
    return this.over.aborted || this.#within?.isOver() === true;
  }

  throwIfOver(): void {
    if (this.isOver()) throw this.over.reason;
  }

  /** For when the work is done. Its timers would keep this process from ending. */
  stop(): void {
    for (const timer of this.#timers) clearTimeout(timer);
  }

  #reason(): Error {
    return new Error(`the time limit of ${this.ms} ms is used up`);
  }
}

/**
 * Waits for work that should end by itself when the time is up, and gives it up a little later. That stops nothing. So `abandoned`
 * gets what may still come of it, for whoever has to clean up after it.
 */
export async function inTime<Result>(
  deadline: Deadline,
  what: string,
  work: () => Promise<Result>,
  { patienceMs = PATIENCE_MS, abandoned }: { readonly patienceMs?: number; readonly abandoned?: (late: Promise<Result>) => void } = {},
): Promise<Result> {
  if (deadline.left() <= 0) throw deadline.ended.reason ?? new Error(`the time limit of ${deadline.ms} ms is used up`);
  const asked = work();
  let timer: NodeJS.Timeout | undefined;
  let wait = () => {};
  const enough = new Promise<never>((_, reject) => {
    wait = () => {
      timer = setTimeout(() => {
        // Without this, a failure that nobody waits for would end the process.
        asked.catch(() => {});
        abandoned?.(asked);
        reject(new Error(`${what} did not end when its time was up, and nobody waits for it any more`));
      }, patienceMs);
    };
    if (deadline.ended.aborted) wait();
    else deadline.ended.addEventListener("abort", wait, { once: true });
  });
  try {
    return await Promise.race([asked, enough]);
  } finally {
    deadline.ended.removeEventListener("abort", wait);
    clearTimeout(timer);
  }
}

/** What `work` gives, or something else when it takes longer than this. Only for what nobody has to clean up after. */
export async function orAfter<Result>(work: Promise<Result>, ms: number, otherwise: () => Result): Promise<Result> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<Result>((resolve) => (timer = setTimeout(() => resolve(otherwise()), ms)));
  work.catch(() => {});
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
