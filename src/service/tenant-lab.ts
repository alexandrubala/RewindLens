import type { Adapter } from "../causal/adapter.ts";
import type { Branch, CapturedPoint, Job as Asked, Lab } from "../causal/lab.ts";
import { digestOf } from "../core/canonical.ts";
import type { Lease } from "../core/database.ts";
import { patched } from "../incidents/incident.ts";
import type { CleanupReceipt, ExecResult, ProviderInfo } from "../providers/provider.ts";
import { USUAL_SIZE } from "../providers/virtax/capacity.ts";
import { machineOf, snapshotOf } from "./limits.ts";
import type { Fixture } from "./shared-policy.ts";
import type { Store } from "./store.ts";

export interface TenantLabOptions {
  readonly lab: Lab;
  readonly store: Store;
  readonly job: string;
  readonly lease: Lease;
  readonly fixture: Fixture;
}

/**
 * A lab that belongs to one job. Before every single thing it does, it asks the store whether the job may still go on, whether the
 * worker still has it, whether the machine or the snapshot was made for this very job, and whether what is made has room in what
 * was reserved. It is what stands between a job and the machines, so it does not go by what whoever calls it says of itself.
 *
 * What goes into a machine is looked at here again: the application, the repairs and the events of the fixture, and nothing else.
 */
export class TenantLab implements Lab {
  readonly info: ProviderInfo;
  readonly forks: Lab["forks"];
  readonly adapter: Adapter;
  readonly #its: TenantLabOptions;
  readonly #events: ReadonlySet<string>;
  readonly #patches: ReadonlySet<string>;

  constructor(options: TenantLabOptions) {
    const { lab, fixture: { incident, trace, adapter } } = options;
    if (lab.info.live !== false) throw new Error("no job of a tenant is run on a cluster");
    this.#its = options;
    this.info = lab.info;
    this.forks = lab.forks;
    this.adapter = adapter;
    this.#events = new Set([...incident.warmUp, ...trace.events, ...incident.ordinary.events, ...incident.cleanRoom.events].map(digestOf));
    this.#patches = new Set(incident.interventions.map((intervention) => patched(incident.app, intervention)));
  }

  async start(name: string, app: string): Promise<Branch> {
    const { lab, fixture } = this.#its;
    if (app !== fixture.incident.app) throw new Error("this application is not the one of the job");
    return await this.#make("machine", name, () => lab.start(name, app));
  }

  async capture(branch: Branch, name: string): Promise<CapturedPoint> {
    const { lab, store, job, lease } = this.#its;
    store.owned(job, lease, "machine", branch);
    return await this.#make("snapshot", name, () => lab.capture(branch, name));
  }

  async fork(point: CapturedPoint, name: string): Promise<Branch> {
    const { lab, store, job, lease } = this.#its;
    store.owned(job, lease, "snapshot", point);
    return await this.#make("machine", name, () => lab.fork(point, name));
  }

  async send(branch: Branch, asked: Asked, timeoutMs: number): Promise<ExecResult> {
    const { lab, store, job, lease, fixture } = this.#its;
    store.owned(job, lease, "machine", branch);
    if (asked.seed !== fixture.trace.seed || (asked.patch !== null && !this.#patches.has(asked.patch)) || !asked.events.every((event) => this.#events.has(digestOf(event)))) {
      throw new Error("this is not among what the fixture of the job does");
    }
    return await lab.send(branch, asked, timeoutMs);
  }

  /** Goes by the name, which the lab keeps apart from those of other jobs. It is also done for a job that may not go on. */
  async release(name: string): Promise<CleanupReceipt> {
    return this.#written(await this.#its.lab.release(name), name);
  }

  async cleanup(): Promise<CleanupReceipt> {
    return this.#written(await this.#its.lab.cleanup());
  }

  async #make<Made extends { readonly id: string }>(kind: "machine" | "snapshot", name: string, work: () => Promise<Made>): Promise<Made> {
    const { store, job, lease } = this.#its;
    store.asks(job, lease, kind, name, kind === "machine" ? machineOf(USUAL_SIZE) : snapshotOf(USUAL_SIZE));
    const made = await work();
    store.made(job, lease, kind, name, made.id);
    return made;
  }

  /** What cannot be written down as gone counts as there, and then what was reserved for the job is not given back. */
  #written(receipt: CleanupReceipt, name?: string): CleanupReceipt {
    const { store, job, lease } = this.#its;
    if (receipt.left.length > 0) return receipt;
    try {
      store.gone(job, lease, name);
    } catch {}
    return receipt;
  }
}
