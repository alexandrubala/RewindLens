import type { Client, Node } from "virtax";
import type { Calls } from "./calls.ts";

/** What each machine of a run is given. A fork has the size of what was captured, and cannot be given another. */
export interface Size {
  readonly cpus: number;
  readonly memoryBytes: number;
}

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
/** What the SDK gives a machine for which nothing is asked. Every recorded run had it, though none of them said so. */
export const USUAL_SIZE: Size = { cpus: 1, memoryBytes: GiB };
export const SIZES = { cpus: { least: 1, most: 8 }, memoryMiB: { least: 256, most: 16_384 } } as const;

/** What a disk made from an image may hold at least, by the vendor's documents. It takes up only what is written to it. */
const DISK_BYTES = 10 * GiB;

/** What the workers said of themselves at one moment. Others may use the same cluster, and nothing here is reserved. */
export interface Room {
  readonly size: Size;
  /** The most machines that this run has at once. */
  readonly machines: number;
  readonly workers: number;
  /** Workers that did not say how much they have. */
  readonly silent: number;
  /** Machines of this size that would fit now by the rules the vendor documents, or null when no worker says enough. */
  readonly fits: number | null;
  readonly poolFreeBytes: number | null;
  /** Why not even one machine can be placed. */
  readonly impossible: string | null;
  /** Why some may have to wait, or be refused. */
  readonly tight: string | null;
}

/**
 * Asks before anything is made whether it could be placed. The cluster has no call that reserves room, so this is what it looked
 * like at one moment, by the placement rules the vendor documents: enough processors, room for the memory beside what is in use,
 * and within the worker's overcommit. It refuses only where not even one machine would fit. The cluster has the last word.
 */
export async function roomFor(client: Client, calls: Pick<Calls, "ask">, size: Size, machines: number): Promise<Room> {
  const nodes = await calls.ask("node.list", () => client.node.list());
  const workers = nodes.filter((node) => node.kind === "worker" && node.health !== "dead" && node.placement !== "excluded" && (node.membership ?? "serving") === "serving");
  const known = workers.map((worker) => fitting(worker, size));
  const silent = known.filter((each) => each === null).length;
  const fits = silent === known.length ? null : known.reduce<number>((sum, each) => sum + (each ?? 0), 0);
  const free = workers.flatMap(({ poolFree }) => (poolFree === undefined ? [] : [poolFree]));
  const poolFreeBytes = free.length === 0 ? null : free.reduce((sum, each) => sum + each, 0);
  const one = `${size.cpus} ${size.cpus === 1 ? "processor" : "processors"} and ${size.memoryBytes / MiB} MiB of memory`;
  const impossible =
    workers.length === 0 ? "the cluster has no worker that takes machines now"
    : fits === 0 && silent === 0 ? `no worker has room now for one machine with ${one}`
    : null;
  const tight =
    impossible !== null ? null
    : fits !== null && silent === 0 && fits < machines ? `${fits} machines with ${one} fit now, and this run has up to ${machines} at once`
    : poolFreeBytes !== null && poolFreeBytes < machines * DISK_BYTES ? `the workers' part of the pool has ${Math.floor(poolFreeBytes / GiB)} GiB free, and the disks of ${machines} machines could take up ${(machines * DISK_BYTES) / GiB} GiB if all were written full`
    : null;
  return { size, machines, workers: workers.length, silent, fits, poolFreeBytes, impossible, tight };
}

/** How many machines of this size one worker takes now, or null when it has not said what it has. */
function fitting({ cpus, memoryTotal, memoryInUse, memoryGiven, overcommit = 2 }: Node, size: Size): number | null {
  if (cpus === undefined || memoryTotal === undefined) return null;
  if (cpus < size.cpus) return 0;
  const beside = memoryTotal - (memoryInUse ?? 0);
  const promised = memoryTotal * (overcommit === "disabled" ? 1 : overcommit) - (memoryGiven ?? 0);
  return Math.max(0, Math.floor(Math.min(beside, promised) / size.memoryBytes));
}

/**
 * Keeps a run from having more machines than it said it would. Whoever wants one more waits until another is gone, and not for
 * ever. A machine that could not be removed keeps its place.
 */
export class Places {
  readonly #most: number;
  readonly #waitMs: number;
  readonly #taken = new Set<string>();
  readonly #waiting = new Set<() => void>();

  constructor(most: number, waitMs: number) {
    if (!(most >= 1)) throw new RangeError(`a run has to be allowed at least one machine, and not ${most}`);
    this.#most = most;
    this.#waitMs = waitMs;
  }

  async take(name: string, signal?: AbortSignal): Promise<void> {
    const until = performance.now() + this.#waitMs;
    while (this.#taken.size >= this.#most) {
      signal?.throwIfAborted();
      const left = until - performance.now();
      if (left <= 0) throw new Error(`${name} was not made: this run has ${this.#taken.size} machines, which is as many as it may have at once, and none of them went within ${this.#waitMs} ms`);
      await new Promise<void>((resolve) => {
        const go = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", go);
          this.#waiting.delete(go);
          resolve();
        };
        const timer = setTimeout(go, left);
        signal?.addEventListener("abort", go, { once: true });
        this.#waiting.add(go);
      });
    }
    signal?.throwIfAborted();
    this.#taken.add(name);
  }

  /** One place, or all of them. */
  free(name?: string): void {
    if (name === undefined) this.#taken.clear();
    else this.#taken.delete(name);
    for (const go of [...this.#waiting]) go();
  }
}
