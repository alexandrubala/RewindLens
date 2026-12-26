import { setTimeout as sleep } from "node:timers/promises";
import { failed, type Client, type OciMachine, type OciPoint } from "virtax";
import { tasksAdapter, type Adapter } from "../../causal/adapter.ts";
import type { Branch, CapturedPoint, Job, Lab } from "../../causal/lab.ts";
import type { CleanupReceipt, ExecResult, ProviderInfo } from "../provider.ts";
import { messageOf, RUN_LABEL, VirtaxRun, type VirtaxRunOptions } from "./virtax-run.ts";

const PORT = 8080;
/** Refusals that pass by themselves. As in `VirtaxRun`, which the live smoke test's proof holds a digest of. */
const MOMENTARY = ["wrong-phase", "not-ready", "disk-not-let-go", "disk-in-use"];

export interface VirtaxLabOptions extends VirtaxRunOptions {
  /** `vendor-fake` is the in-memory control plane of `virtax/testing`. It is never reported as live. */
  readonly cluster: "real" | "vendor-fake";
  /** The kind of application to run. The one with suspended tasks, unless given. */
  readonly adapter?: Adapter;
  /** An OCI image with Node 22 in it, and with what the adapter needs besides. */
  readonly image: string;
  /** True only after the live smoke test's evidence has been checked for this cluster. */
  readonly memoryProven?: boolean;
}

/**
 * Applications as microVMs. Starting, capturing and forking is `VirtaxRun`'s work, unchanged from the live smoke test, so
 * that test's proof covers it: own network, no way out, everything labelled. New here is only that a single branch can be
 * removed as soon as it has answered. Validated on a real Virtax cluster with checkout and inventory fixtures at 0ccf295.
 */
export class VirtaxLab implements Lab {
  readonly info: ProviderInfo;
  readonly forks = "memory";
  readonly adapter: Adapter;
  readonly #client: Client;
  readonly #image: string;
  readonly #waitMs: number;
  readonly #retryMs: number;
  readonly #run: VirtaxRun;
  readonly #machines = new Map<string, OciMachine>();
  readonly #points = new Map<string, OciPoint>();
  /** The boot disk made for each branch, by the branch's name. */
  readonly #disks = new Map<string, string>();

  constructor(options: VirtaxLabOptions) {
    const real = options.cluster === "real";
    this.info = {
      kind: "virtax",
      label: real ? "Virtax cluster" : "NOT LIVE: Virtax SDK on the vendor's fake control plane, no microVMs",
      live: real,
      capturesMemory: real && options.memoryProven === true,
    };
    this.adapter = options.adapter ?? tasksAdapter;
    this.#client = options.client;
    this.#image = options.image;
    this.#waitMs = options.waitMs ?? 120_000;
    this.#retryMs = options.retryMs ?? 30_000;
    this.#run = new VirtaxRun({
      ...options,
      observe: {
        ...options.observe,
        created: (resource) => {
          if (resource.type === "disk") this.#disks.set(resource.name, resource.id);
          options.observe?.created?.(resource);
        },
      },
    });
  }

  async start(name: string, app: string): Promise<Branch> {
    return this.#known(name, await this.#run.boot(name, this.#image, this.adapter.serve(PORT, app)));
  }

  async capture(branch: Branch, name: string): Promise<CapturedPoint> {
    const point = await this.#run.capture(this.#machine(branch), name);
    this.#points.set(point.id, point);
    return { id: point.id, name };
  }

  async fork(point: CapturedPoint, name: string): Promise<Branch> {
    const from = this.#points.get(point.id);
    if (from === undefined) throw new Error(`no such point: ${point.id}`);
    return this.#known(name, await this.#run.fork(from, name));
  }

  async send(branch: Branch, job: Job, timeoutMs: number): Promise<ExecResult> {
    return await this.#run.exec(this.#machine(branch), this.adapter.ask, { input: this.adapter.question(PORT, job), timeoutMs });
  }

  /**
   * Goes by the run's label and the branch's name together, asked of the cluster and checked again here. So it finds a
   * machine whose start failed or whose creation gave no answer, and never touches another branch, a point or another run.
   */
  async release(name: string): Promise<CleanupReceipt> {
    const removed: string[] = [];
    const left: { id: string; why: string }[] = [];
    try {
      for (const machine of await this.#machinesOf(name)) {
        await this.#untilGone(async () => {
          // A machine its worker cannot start is `stopped` and still wanted `running`.
          if (machine.phase !== "stopped" || machine.wanted !== "stopped") {
            await this.#client.machine.stop(machine, { force: true, wait: true, signal: AbortSignal.timeout(this.#waitMs) });
          }
          await this.#client.machine.remove(machine);
        });
        removed.push(machine.id);
      }
      for (const disk of await this.#disksOf(name)) {
        await this.#untilGone(() => this.#client.disk.remove(disk));
        removed.push(disk.id);
      }
      for (const { id } of [...(await this.#machinesOf(name)), ...(await this.#disksOf(name))]) left.push({ id, why: "the cluster still lists it after its removal" });
    } catch (error) {
      left.push({ id: `branch ${name}`, why: messageOf(error) });
    }
    this.#machines.delete(name);
    return { removed: removed.filter((id) => !left.some((each) => each.id === id)), left };
  }

  async cleanup(): Promise<CleanupReceipt> {
    return await this.#run.cleanup();
  }

  async #machinesOf(name: string) {
    const { labels } = this.#run;
    const listed = await this.#patiently(() => this.#client.machine.list({ labels }));
    return listed.filter((machine) => machine.labels?.[RUN_LABEL] === labels[RUN_LABEL] && machine.name === `forklab-${name}`);
  }

  async #disksOf(name: string) {
    const { labels } = this.#run;
    const listed = await this.#patiently(() => this.#client.disk.list({ labels, frozen: false }));
    return listed.filter((disk) => disk.labels?.[RUN_LABEL] === labels[RUN_LABEL] && disk.name === `forklab-${name}-boot`);
  }

  async #untilGone(remove: () => Promise<void>): Promise<void> {
    try {
      await this.#patiently(remove);
    } catch (error) {
      // Gone already, as after a removal whose answer was lost.
      if (!failed(error, "missing")) throw error;
    }
  }

  async #patiently<Result>(ask: () => Promise<Result>): Promise<Result> {
    const deadline = performance.now() + this.#retryMs;
    for (let pause = 100; ; pause = Math.min(pause * 2, 2000)) {
      try {
        return await ask();
      } catch (error) {
        const passes = failed(error) && (MOMENTARY.includes(error.failure.code) || error.failure.class === "unavailable");
        if (!passes || performance.now() + pause > deadline) throw error;
        await sleep(pause);
      }
    }
  }

  #known(name: string, machine: OciMachine): Branch {
    this.#machines.set(name, machine);
    const disk = this.#disks.get(`forklab-${name}-boot`);
    return { id: machine.id, name, ...(disk === undefined ? {} : { disk }) };
  }

  #machine(branch: Branch): OciMachine {
    const machine = this.#machines.get(branch.name);
    if (machine === undefined || machine.id !== branch.id) throw new Error(`no such branch: ${branch.id}`);
    return machine;
  }
}
