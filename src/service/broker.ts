import type { DiagnosisBody } from "../causal/diagnosis.ts";
import { UsageError } from "../core/usage-error.ts";
import { USUAL_SIZE } from "../providers/virtax/capacity.ts";
import { needOf, type Limits } from "./limits.ts";
import { approvedFixture } from "./shared-policy.ts";
import { Store, type Job, type Thing, type Usage } from "./store.ts";

/** What a tenant may ask for. All of it is a choice among things that were read here, and none of it goes into a machine. */
export interface Order {
  readonly fixture: string;
  /** The longest time for the whole job. */
  readonly ms?: number;
  readonly parallel?: number;
}
/** What a tenant sees of a job: neither whose it is, nor which process works on it. */
export type Seen = Omit<Job, "tenant" | "worker" | "sha256">;

/** Repairs and fresh starts of one job, apart from its search. */
export const REHEARSALS = 60;
/** The most replays of a job's search. */
export const REPLAYS = 400;

const seen = ({ tenant: _, worker: __, sha256: ___, ...rest }: Job): Seen => rest;

/**
 * All that a tenant can do, and each of it with a token. Who is asking comes from the token alone: there is no place to name a
 * tenant, and what somebody else has is answered like what never was. It makes, forks and removes nothing. That is for a worker,
 * which holds the way to the machines, and which a tenant does not reach.
 *
 * It is a library, and listens to nobody. Whoever puts a network in front of it has to bring what that takes.
 */
export class Broker {
  readonly #store: Store;

  constructor(store: Store) {
    this.#store = store;
  }

  submit(token: string, order: Order): Seen {
    return seen(this.#store.submit(token, ({ limits }) => {
      for (const key of Object.keys(order)) if (!["fixture", "ms", "parallel"].includes(key)) throw new UsageError("an order has a fixture, and may have ms and parallel. Nothing was accepted");
      if (typeof order.fixture !== "string") throw new UsageError("an order has the name of a fixture. Nothing was accepted");
      const { id, sha256 } = approvedFixture(order.fixture);
      const ms = whole("ms", order.ms ?? limits.jobMs, 1000, limits.jobMs);
      const parallel = whole("parallel", order.parallel ?? 1, 1, 8);
      const amounts = needOf(USUAL_SIZE, parallel);
      // The source, the branch that is left alone, and every replay there may be.
      return { fixture: id, sha256, ms, parallel, amounts, forks: 2 + REPLAYS + REHEARSALS, credits: amounts.cpus * ms };
    }));
  }

  list(token: string): Seen[] {
    return this.#store.jobsOf(token).map(seen);
  }

  get(token: string, job: string): Seen {
    return seen(this.#store.jobOf(token, job));
  }

  /** The conclusions, or null when there are none. */
  result(token: string, job: string): DiagnosisBody | null {
    const result = this.#store.resultOf(token, job);
    return result === null ? null : (JSON.parse(result) as DiagnosisBody);
  }

  things(token: string, job: string): Thing[] {
    return this.#store.thingsOf(token, job);
  }

  usage(token: string): Usage & { readonly limits: Limits } {
    return this.#store.usageOf(token);
  }

  cancel(token: string, job: string): Seen {
    return seen(this.#store.cancel(token, job));
  }

  /** Asks for another try to remove what could not be shown to be gone. */
  recover(token: string, job: string): Seen {
    return seen(this.#store.askAgain(token, job));
  }
}

function whole(name: string, value: unknown, least: number, most: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < least || value > most) throw new UsageError(`${name} takes a whole number from ${least} to ${most}. Nothing was accepted`);
  return value;
}
