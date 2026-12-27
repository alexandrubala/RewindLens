import { setTimeout as sleep } from "node:timers/promises";
import { VirtaxError } from "virtax";
import type { Deadline } from "../../core/deadline.ts";
import { withoutSecrets } from "../../core/secrets.ts";
import { answeredBy, endedBy, NEVER_SENT } from "./transport.ts";

/** Longest wait for the answer to one call that does not itself wait for a machine, disk or point. */
export const CALL_MS = 30_000;
/** For all that has to be removed, whatever the run before it has used up. */
export const TEARDOWN_MS = 300_000;
/** gRPC ends a call at its deadline by itself. This much later its caller goes on without it. */
const GRACE_MS = 1000;

/** Refusals the Virtax docs answer with "ask again a moment later". Nothing was made or removed when one comes back. */
const MOMENTARY = ["wrong-phase", "not-ready", "disk-not-let-go", "disk-in-use", "network-in-use"];
/** The SDK's own words for a call that did not leave this computer, and for one that no control node took on. */
const NOT_SENT = ["api-unreachable", "no-leader", "no-address", "not-connected", "certificate-refused", "closed"];

/**
 * What is known of a call that gave no result. `refused` and `not-sent` changed nothing. After `unknown` the cluster may have
 * done it, or may still do it.
 */
export type Outcome = "refused" | "not-sent" | "unknown";

/** One call that failed, or that had to be asked again. It holds nothing of what was asked for, since that may be somebody's data. */
export interface CallRecord {
  /** The SDK's name of the call, after the name of what it was for, such as `fork-a.machine.create`. */
  readonly stage: string;
  readonly outcome: Outcome | "answered";
  /** As the SDK sorts failures, or null for one that is not the SDK's, such as that this side gave up waiting. */
  readonly class: string | null;
  /** The SDK's, or `unlisted` for a refusal that it has no code for. */
  readonly code: string | null;
  readonly attempts: number;
  /** For all attempts and the pauses between them. */
  readonly ms: number;
  readonly message: string | null;
}

/**
 * One attempt of a call that failed at least once, told as soon as it is over, so that it is known also of a run that is killed in
 * the pause after it. An attempt that was answered follows only after one that was not.
 */
export interface AttemptRecord {
  readonly stage: string;
  /** From 1 on. */
  readonly attempt: number;
  readonly outcome: Outcome | "answered";
  readonly class: string | null;
  readonly code: string | null;
  /** For this attempt alone. */
  readonly ms: number;
  /** How long nothing is done before the next one, or null where this was the last. */
  readonly pauseMs: number | null;
  readonly message: string | null;
}

/** Keeps what the SDK said, and adds which call it was, how often and how long it was tried, and whether it may have been done. */
export class CallFailed extends Error {
  readonly record: CallRecord;

  constructor(record: CallRecord, cause: unknown) {
    const { stage, outcome, code, attempts, ms, message } = record;
    const known = outcome === "unknown" ? "without an answer, so whether it was done is not known" : outcome === "not-sent" ? "not sent" : "refused";
    super(`${message} (${stage}: ${known}${code === null ? "" : `, ${record.class}/${code}`}, ${attempts} ${attempts === 1 ? "attempt" : "attempts"}, ${ms} ms)`, { cause });
    this.record = record;
  }
}

/** A wait for a machine, disk or point was given up. What was waited for goes on, or not. */
export class TookTooLong extends Error {}

/** This side stopped waiting. The call may go on, and `late` still tells how it ends. */
class GaveUp extends Error {
  readonly late: Promise<unknown>;

  constructor(ms: number, late: Promise<unknown>) {
    super(`no answer within ${ms} ms`);
    this.late = late;
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What the SDK says of a failure, also inside a `CallFailed`. */
export function failureOf(error: unknown): VirtaxError["failure"] | undefined {
  const from = error instanceof CallFailed ? error.cause : error;
  return from instanceof VirtaxError ? from.failure : undefined;
}

/** Where the SDK knows no code for a refusal it makes one up from the words, and those may be anything. The words are kept apart. */
const UNLISTED = "unlisted";

/** The class and the code, or nulls for what is not the SDK's failure. */
function sorted(error: unknown): Pick<CallRecord, "class" | "code"> {
  const failure = failureOf(error);
  if (failure === undefined) return { class: null, code: null };
  const { code, message } = failure;
  const ofWords = code !== message && code === message.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replaceAll(/^-|-$/g, "");
  return { class: failure.class, code: ofWords ? UNLISTED : code };
}

const isMomentary = (error: unknown): boolean => MOMENTARY.includes(failureOf(error)?.code ?? "");

/** Something is not there. That is how a removal ends whose first answer was lost, and it still has to be seen that the thing is gone. */
export const isMissing = (error: unknown): boolean => failureOf(error)?.class === "missing";

/**
 * The cluster says that it has no such machine, disk, point or network. The class alone does not say so: the SDK gives it to
 * every NOT_FOUND, also to one from something in between, or about something else.
 */
export function isNoSuch(error: unknown, kind: "machine" | "point" | "disk" | "network", id: string): boolean {
  const failure = failureOf(error);
  if (failure?.class !== "missing" || failure.code !== `no-such-${kind}`) return false;
  const named = (failure as unknown as Readonly<Record<string, unknown>>)[kind];
  return named === undefined || named === "" || named === id;
}

export function outcomeOf(error: unknown): Outcome {
  if (error instanceof CallFailed) return error.record.outcome === "answered" ? "unknown" : error.record.outcome;
  const failure = failureOf(error);
  // Whatever is not the SDK's own refusal may have come after the answer, as from a reader that failed. So nothing is known.
  if (failure === undefined) return "unknown";
  if (failure.class !== "unavailable") return "refused";
  return NOT_SENT.includes(failure.code) || failure.message.includes(NEVER_SENT) ? "not-sent" : "unknown";
}

/**
 * What the cluster or the SDK says, as it may be kept: without what looks like a secret, and without the addresses that gRPC
 * adds, since evidence names the cluster only by a digest. The class, the code and all other words stay.
 */
export const toldBy = (message: string): string =>
  withoutSecrets(message.replaceAll(/\s*,?\s*(?:remote_addr|local_addr|peer)=[^\s,;)]+/g, "").replaceAll(/\b(E[A-Z]{4,}) (?:\[?[0-9a-f.:]+\]?(?::\d+)?)(?=$|[\s,;)])/g, "$1 [address]").trim());

export interface CallsOptions {
  /** For one attempt of a call that does not wait. */
  readonly callMs: number;
  /** How long a call is asked again that surely did nothing, or that may be repeated. */
  readonly retryMs: number;
  /** Ends pauses and waits, and lets nothing new begin. A call that was sent is let finish, until its own deadline. */
  readonly signal?: AbortSignal | undefined;
  /** The end of the whole run. No call gets a deadline after it, one that makes something included, and none begins then. */
  readonly until?: Deadline | undefined;
  /** For all calls together, counted from now. */
  readonly budgetMs?: number;
  /** Told of every call that failed or was asked more than once. */
  readonly observe?: ((record: CallRecord) => void) | undefined;
  /** Told of each attempt of such a call. */
  readonly attempt?: ((record: AttemptRecord) => void) | undefined;
}

/**
 * The way to the cluster for all that has to end. Every call has a deadline that gRPC keeps, and none is asked a second time
 * unless that can do no harm.
 */
export class Calls {
  readonly #options: CallsOptions;
  readonly #began = performance.now();

  constructor(options: CallsOptions) {
    this.#options = options;
  }

  /** The same calls with a budget of their own, whatever the run has used up, and deaf to whoever tells it to stop. */
  forTeardown(budgetMs: number): Calls {
    const { signal: _, until: __, ...rest } = this.#options;
    return new Calls({ ...rest, budgetMs });
  }

  /**
   * For what only looks. It is asked again like `ask`. When the run is told to stop, the call is ended at once, here and at the
   * cluster, since nothing can come of it: whoever cleans up does not wait for an answer that nobody wants.
   */
  async read<Result>(stage: string, work: () => Promise<Result>, ms = this.#options.callMs): Promise<Result> {
    const { signal } = this.#options;
    try {
      return await this.ask(stage, () => endedBy(signal, work), ms);
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
  }

  /** For what may be repeated, such as removing something by its id: once more is as good as once. */
  async ask<Result>(stage: string, work: () => Promise<Result>, ms = this.#options.callMs): Promise<Result> {
    return await this.#tried(stage, work, ms, (error) => error instanceof GaveUp || failureOf(error)?.class === "unavailable" || isMomentary(error));
  }

  /**
   * For what makes something. After `unknown` a second call could make a second one, so it is asked again only when the first
   * was refused for the moment or never sent. `late` gets the answer that comes when nobody waits for it any more.
   */
  async once<Result>(stage: string, work: () => Promise<Result>, late?: (answer: Promise<Result>) => void): Promise<Result> {
    try {
      return await this.#tried(stage, work, this.#options.callMs, (error) => outcomeOf(error) === "not-sent" || isMomentary(error));
    } catch (error) {
      const gaveUp = error instanceof CallFailed ? error.cause : undefined;
      if (gaveUp instanceof GaveUp) late?.(gaveUp.late as Promise<Result>);
      throw error;
    }
  }

  /**
   * For the SDK's own waits, which have no limit: `work` gets a signal that ends them. It is not repeated. Being told to stop
   * ends it with the reason for that, and the end of its time with a `TookTooLong`.
   */
  async wait<Result>(stage: string, ms: number, work: (signal: AbortSignal) => Promise<Result>): Promise<Result> {
    const { signal } = this.#options;
    signal?.throwIfAborted();
    const began = performance.now();
    const most = this.#within(ms);
    const limit = AbortSignal.timeout(most);
    try {
      // The signal speaks first. The deadline is for the calls inside such a wait that take no signal.
      return await this.#attempt(() => work(signal === undefined ? limit : AbortSignal.any([limit, signal])), most + GRACE_MS);
    } catch (error) {
      signal?.throwIfAborted();
      const failure = failureOf(error);
      if (!limit.aborted && failure === undefined) throw error;
      const said = { outcome: outcomeOf(error), ...sorted(error), ms: Math.round(performance.now() - began), message: toldBy(messageOf(error)) };
      const record: CallRecord = { stage, attempts: 1, ...said };
      this.#tell({ stage, attempt: 1, pauseMs: null, ...said }, record);
      throw limit.aborted ? new TookTooLong(`${stage} took longer than ${most} ms`, { cause: error }) : new CallFailed(record, error);
    }
  }

  async #tried<Result>(stage: string, work: () => Promise<Result>, ms: number, again: (error: unknown) => boolean): Promise<Result> {
    const { retryMs, signal } = this.#options;
    const began = performance.now();
    const spent = () => Math.round(performance.now() - began);
    for (let attempts = 1, pause = 100; ; attempts++, pause = Math.min(pause * 2, 2000)) {
      signal?.throwIfAborted();
      const sent = performance.now();
      const alone = () => Math.round(performance.now() - sent);
      try {
        const result = await this.#attempt(work, this.#within(ms));
        const said = { outcome: "answered", class: null, code: null, message: null } as const;
        if (attempts > 1) this.#tell({ stage, attempt: attempts, ms: alone(), pauseMs: null, ...said }, { stage, attempts, ms: spent(), ...said });
        return result;
      } catch (error) {
        const said = { outcome: outcomeOf(error), ...sorted(error), message: toldBy(messageOf(error)) };
        if (again(error) && spent() + pause <= retryMs && this.#left() > pause && !signal?.aborted) {
          this.#tell({ stage, attempt: attempts, ms: alone(), pauseMs: pause, ...said });
          await sleep(pause, undefined, signal === undefined ? {} : { signal }).catch(() => signal!.throwIfAborted());
          continue;
        }
        const record: CallRecord = { stage, attempts, ms: spent(), ...said };
        this.#tell({ stage, attempt: attempts, ms: alone(), pauseMs: null, ...said }, record);
        throw new CallFailed(record, error);
      }
    }
  }

  /** Whoever listens may fail. What the cluster has answered still counts, and what has to be removed is still removed. */
  #tell(attempt: AttemptRecord, record?: CallRecord): void {
    const { observe, attempt: each } = this.#options;
    for (const say of [() => each?.(attempt), () => record !== undefined && observe?.(record)]) {
      try {
        say();
      } catch {}
    }
  }

  async #attempt<Result>(work: () => Promise<Result>, ms: number): Promise<Result> {
    const asked = answeredBy(Date.now() + ms, work);
    let timer: NodeJS.Timeout | undefined;
    const enough = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Whoever cares gets it through `late`. Without this, a failure that nobody waits for ends the process.
        asked.catch(() => {});
        reject(new GaveUp(ms, asked));
      }, ms + GRACE_MS);
    });
    try {
      return await Promise.race([asked, enough]);
    } finally {
      clearTimeout(timer);
    }
  }

  #left(): number {
    const { budgetMs = Infinity, until } = this.#options;
    return Math.min(budgetMs - (performance.now() - this.#began), until?.left() ?? Infinity);
  }

  #within(ms: number): number {
    const left = this.#left();
    if (this.#options.until !== undefined && this.#options.until.left() <= 0) throw this.#options.until.ended.reason ?? new Error(`the time limit of ${this.#options.until.ms} ms is used up`);
    if (left <= 0) throw new Error(`the ${this.#options.budgetMs} ms for removing things are used up`);
    return Math.ceil(Math.min(ms, left));
  }
}
