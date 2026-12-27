import { REMOVAL_MS, removing } from "../causal/bounded-lab.ts";
import { diagnose } from "../causal/diagnosis.ts";
import { Deadline } from "../core/deadline.ts";
import { LeaseLost, type Lease } from "../core/database.ts";
import { DEFAULT_IMAGE } from "../live/settings.ts";
import { thisProcess } from "../providers/virtax/recovery.ts";
import type { ProcessId } from "../providers/virtax/journal.ts";
import { REHEARSALS, REPLAYS } from "./broker.ts";
import { assertMayServe, type Platform } from "./platform.ts";
import { approvedFixture, assertMayBeShared } from "./shared-policy.ts";
import type { Job, Store } from "./store.ts";
import { TenantLab } from "./tenant-lab.ts";

export interface WorkerOptions {
  readonly store: Store;
  readonly platform: Platform;
  /** How long nothing may be heard of a worker before another one takes its job over. */
  readonly leaseMs?: number;
}

/**
 * Does the jobs of tenants, one after the other, and looks after those whose worker is gone. Several of them may work on one store,
 * in processes of their own.
 */
export class Worker {
  readonly #store: Store;
  readonly #platform: Platform;
  readonly #leaseMs: number;
  readonly #me = JSON.stringify(thisProcess());

  constructor({ store, platform, leaseMs = 30_000 }: WorkerOptions) {
    assertMayServe(platform);
    this.#store = store;
    this.#platform = platform;
    this.#leaseMs = leaseMs;
  }

  /** Removes what lost jobs have left, where that can be shown. One that somebody else looks after is left to them. */
  async recover(): Promise<Job[]> {
    const done: Job[] = [];
    for (const { id, worker } of this.#store.lost()) {
      const taken = this.#store.takeOver(id, this.#me, REMOVAL_MS + this.#leaseMs);
      if (taken === null) continue;
      const known = JSON.parse(worker!) as ProcessId;
      const receipt = await removing(this.#platform.recover({ id, worker: known, things: taken.things })).catch((error: unknown) => ({ removed: [], left: [{ id: "unknown", why: messageOf(error) }] }));
      done.push(this.#store.recovered(id, taken.lease, { ...receipt, settled: "settled" in receipt && receipt.settled === true }));
    }
    return done;
  }

  /** The next job for which there is room, from its beginning to the removal of all it made. Null when there is none. */
  async next(signal?: AbortSignal): Promise<Job | null> {
    signal?.throwIfAborted();
    const claimed = this.#store.claim(this.#me, this.#leaseMs);
    return claimed === null ? null : await this.#do(claimed.job, claimed.lease, signal);
  }

  async #do(job: Job, lease: Lease, signal: AbortSignal | undefined): Promise<Job> {
    const store = this.#store;
    const told = new AbortController();
    const stop = AbortSignal.any([told.signal, ...(signal === undefined ? [] : [signal])]);
    const beats = setInterval(() => {
      try {
        store.beat(job.id, lease, this.#leaseMs, REMOVAL_MS);
      } catch (error) {
        told.abort(error);
      }
    }, this.#leaseMs / 3);
    const deadline = new Deadline(job.ms);
    let end: Parameters<Store["finish"]>[2];
    try {
      const fixture = approvedFixture(job.fixture);
      if (fixture.sha256 !== job.sha256) throw new Error("the fixture was changed since the job was accepted");
      const cannot = this.#platform.cannot(fixture.adapter);
      if (cannot !== null) throw new Error(`${this.#platform.name} cannot run ${fixture.id}: ${cannot}`);
      assertMayBeShared(fixture.contents, DEFAULT_IMAGE);
      const { incident, trace, adapter } = fixture;
      const lab = new TenantLab({ lab: this.#platform.open({ id: job.id, adapter, deadline, signal: stop }), store, job: job.id, lease, fixture });
      const { body } = await diagnose({
        lab, incident, trace, emit: () => {}, concurrency: job.parallel, maxRuns: REPLAYS, maxRehearsals: REHEARSALS, maxMs: job.ms, execTimeoutMs: 60_000, exact: false, signal: stop, within: deadline,
      });
      const why = told.signal.aborted ? messageOf(told.signal.reason) : null;
      const outcome = why === "the job was cancelled" ? "cancelled" : deadline.isOver() ? "expired" : body.outcome;
      end = { outcome, problem: why ?? body.problems[0] ?? null, result: JSON.stringify(body), clean: body.cleanedUp };
    } catch (error) {
      // Before a lab was opened nothing was made, and the store has no thing of the job. It looks at that itself.
      end = { outcome: "failed", problem: messageOf(error), result: null, clean: true };
    } finally {
      clearInterval(beats);
      deadline.stop();
    }
    try {
      return store.finish(job.id, lease, end);
    } catch (error) {
      if (!(error instanceof LeaseLost)) throw error;
      // As after this computer was asleep. What this worker saw removed is removed all the same, unless somebody else is at it now.
      const taken = end.clean ? store.takeOver(job.id, this.#me, this.#leaseMs) : null;
      return taken === null ? { ...job, problem: "another worker looks after it now" } : store.recovered(job.id, taken.lease, { removed: [], left: [], settled: true });
    }
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
