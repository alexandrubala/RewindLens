import { MEDIAN_FROM } from "../../benchmark/statistics.ts";
import type { StorageSeen } from "./storage.ts";
import type { Timing } from "./virtax-run.ts";

/** Some times of one kind, by the clock of this computer, with the way to the cluster and back in them. */
export interface Times {
  readonly count: number;
  readonly least: number;
  /** Null for fewer than say something of a middle. */
  readonly median: number | null;
  readonly most: number;
}

/**
 * What a run saw of its disks, summed up. Null is what the cluster did not say of all of them: a sum over the ones it spoke of would
 * look like a figure for all. The last fields have no source at all in this version of the SDK. They are there so that nobody takes
 * the others for them.
 */
export interface StorageSummary {
  /** A copy of a disk until it can be used. Nothing of what is on it is moved, so this says nothing of how fast a disk is. */
  readonly copies: Times | null;
  /** A capture until its machine goes on, and then until the point can be used. */
  readonly captures: Times | null;
  readonly pointsReady: Times | null;
  readonly disks: {
    readonly seen: number;
    /** How large they look to their machines, all together. Copies share what they have in common, so this is no use of any room. */
    readonly logicalBytes: number;
    /** What they have of their own beside what they share, by the last that was said of each. */
    readonly ownBytes: number | null;
  };
  readonly points: { readonly seen: number; readonly memoryBytes: number };
  /** By the machines' own disks, over the life of each. */
  readonly drives: { readonly seen: number; readonly readBytes: number | null; readonly writtenBytes: number | null };
  /** Of the disks and points that somebody had pinned, how many were whole on every worker that they were meant for. */
  readonly pinned: { readonly whole: number; readonly partly: number };
  readonly physicalBytes: null;
  readonly operationsPerSecond: null;
  readonly latencyMs: null;
}

const timesOf = (all: readonly number[]): Times | null => {
  if (all.length === 0) return null;
  const sorted = [...all].sort((one, other) => one - other);
  const middle = (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.ceil((sorted.length - 1) / 2)]!) / 2;
  return { count: sorted.length, least: sorted[0]!, median: sorted.length < MEDIAN_FROM ? null : Math.round(middle * 10) / 10, most: sorted.at(-1)! };
};
/** Nothing is known of a sum when one part is not known, nor of a sum of nothing. */
const sumOf = (all: readonly (number | null)[]): number | null => (all.length === 0 || all.some((each) => each === null) ? null : all.reduce<number>((sum, each) => sum + each!, 0));

/** Listens to what a run is told anyway. It asks the cluster for nothing. */
export class StorageTally {
  readonly #things = new Map<string, StorageSeen>();
  readonly #times: Record<"copies" | "captures" | "pointsReady", number[]> = { copies: [], captures: [], pointsReady: [] };

  seen(each: StorageSeen): void {
    this.#things.set(`${each.kind} ${each.id}`, each);
  }

  timed({ operation, ms }: Timing): void {
    if (/\.(?:disk-copy|pristine-copy)$/.test(operation)) this.#times.copies.push(ms);
    else if (operation.endsWith(".capture")) this.#times.captures.push(ms);
    else if (operation.endsWith(".ready")) this.#times.pointsReady.push(ms);
  }

  summary(): StorageSummary {
    const all = [...this.#things.values()];
    const disks = all.filter((each) => each.kind === "disk");
    const points = all.filter((each) => each.kind === "point");
    const drives = all.flatMap((each) => (each.kind === "machine" ? each.drives : []));
    const pins = [...disks, ...points].flatMap(({ pinned }) => (pinned === null ? [] : [pinned.workers > 0 && pinned.on >= pinned.workers]));
    return {
      copies: timesOf(this.#times.copies), captures: timesOf(this.#times.captures), pointsReady: timesOf(this.#times.pointsReady),
      disks: { seen: disks.length, logicalBytes: disks.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0), ownBytes: sumOf(disks.map(({ ownBytes }) => ownBytes)) },
      points: { seen: points.length, memoryBytes: points.reduce((sum, { memoryBytes }) => sum + memoryBytes, 0) },
      drives: { seen: drives.length, readBytes: sumOf(drives.map(({ readBytes }) => readBytes)), writtenBytes: sumOf(drives.map(({ writtenBytes }) => writtenBytes)) },
      pinned: { whole: pins.filter(Boolean).length, partly: pins.filter((whole) => !whole).length },
      physicalBytes: null, operationsPerSecond: null, latencyMs: null,
    };
  }
}

const sizeOf = (bytes: number) => (bytes < 2 ** 30 ? `${(bytes / 2 ** 20).toFixed(1)} MiB` : `${(bytes / 2 ** 30).toFixed(1)} GiB`);
const timesIn = (times: Times) => `${times.count} in ${times.least} to ${times.most} ms${times.median === null ? "" : `, ${times.median} by the median`}`;

export function formatStorage({ copies, captures, disks, points, drives }: StorageSummary): string[] {
  const unsaid = [
    ...(disks.ownBytes === null ? ["what the copies cost in storage"] : []), ...(drives.readBytes === null || drives.writtenBytes === null ? ["what machines read and wrote"] : []), "disk operations a second", "latency", "room on any NVMe",
  ];
  return [
    `Storage      ${disks.seen} disks that look like ${sizeOf(disks.logicalBytes)} in all, and share what they have in common. ${points.seen} points with ${sizeOf(points.memoryBytes)} of memory`,
    ...(copies === null ? [] : [`             copies of a disk: ${timesIn(copies)}${captures === null ? "" : `. Captures: ${timesIn(captures)}`}, with the way to the cluster and back`]),
    ...(disks.ownBytes === null ? [] : [`             of their own the disks have ${sizeOf(disks.ownBytes)}, by the cluster's word`]),
    ...(drives.readBytes === null || drives.writtenBytes === null ? [] : [`             machines read ${sizeOf(drives.readBytes)} and wrote ${sizeOf(drives.writtenBytes)}, by the cluster's word`]),
    `             not said by the cluster, and so not known: ${unsaid.join(", ")}`,
  ];
}
