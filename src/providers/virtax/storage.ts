import type { Disk, Machine, Point } from "virtax";
import { toldBy } from "./calls.ts";

/** How far the cluster has got with keeping something whole on its workers' own disks. */
interface Pin {
  readonly on: number;
  readonly workers: number;
}

/**
 * What the cluster says of a disk, a point, or what a machine did with its disks. Null is what it did not say, and never
 * nothing: this version of the SDK leaves `ownBytes`, `from`, `readBytes` and `writtenBytes` empty. All sizes are in bytes.
 */
export type StorageSeen =
  | {
      readonly kind: "disk";
      /** When it could be used first, or right before it was removed. */
      readonly moment: "ready" | "removal";
      readonly id: string;
      readonly name: string;
      /** How large it looks to a machine. A copy shares what nobody has written since, so this is not what it costs. */
      readonly sizeBytes: number;
      /** What it has of its own, beside what it shares. */
      readonly ownBytes: number | null;
      /** Held by a point, and changed by nobody. */
      readonly frozen: boolean;
      readonly from: string | null;
      readonly architecture: string | null;
      readonly doubtful: string | null;
      readonly pinned: Pin | null;
    }
  | {
      readonly kind: "point";
      readonly moment: "ready" | "removal";
      readonly id: string;
      readonly name: string;
      readonly of: string;
      /** What every fork of it has. Its memory is kept whole, beside its disks. */
      readonly cpus: number;
      readonly memoryBytes: number;
      readonly disks: Readonly<Record<string, string>>;
      readonly doubtful: string | null;
      readonly pinned: Pin | null;
    }
  | {
      readonly kind: "machine";
      readonly moment: "removal";
      readonly id: string;
      readonly name: string;
      readonly worker: string | null;
      readonly drives: readonly { readonly disk: string; readonly boot: boolean; readonly readBytes: number | null; readonly writtenBytes: number | null }[];
    };

const words = (text: string | undefined): string | null => (text === undefined ? null : toldBy(text));
const bytes = (value: unknown): number | null => (value === undefined || value === null ? null : Number(value));
const pinOf = (pinned: Disk["pinned"]): Pin | null => (pinned === undefined ? null : { on: pinned.on.length, workers: pinned.workers });

export const diskSeen = (disk: Disk, moment: "ready" | "removal"): StorageSeen => ({
  kind: "disk", moment, id: disk.id, name: disk.name ?? "",
  sizeBytes: Number(disk.size), ownBytes: bytes(disk.own), frozen: disk.frozen,
  from: disk.from === undefined ? null : Object.entries(disk.from).map(([kind, id]) => `${kind} ${id}`).join(),
  architecture: disk.architecture ?? null, doubtful: words(disk.doubtful), pinned: pinOf(disk.pinned),
});

export const pointSeen = (point: Point, moment: "ready" | "removal"): StorageSeen => ({
  kind: "point", moment, id: point.id, name: point.name ?? "", of: point.of,
  cpus: point.shape.cpus, memoryBytes: Number(point.shape.memory), disks: { ...point.disks }, doubtful: words(point.doubtful), pinned: pinOf(point.pinned),
});

export const machineSeen = (machine: Machine): StorageSeen => ({
  kind: "machine", moment: "removal", id: machine.id, name: machine.name ?? "", worker: machine.on || null,
  drives: machine.devices.flatMap((device) => (device.kind === "block" ? [{ disk: device.disk, boot: device.boot, readBytes: bytes(device.io?.read), writtenBytes: bytes(device.io?.written) }] : [])),
});

/**
 * Refuses a disk or a point of which the cluster says that nobody can vouch for what it holds, or that it can never be used.
 * A newer cluster refuses to copy such a thing by itself. That is no reason to go on with one on a cluster that does not.
 */
export function assertVouchedFor(what: string, thing: { readonly doubtful?: string; readonly failed?: string }): void {
  if (thing.failed !== undefined) throw new Error(`${what} can never be used: ${toldBy(thing.failed)}`);
  if (thing.doubtful !== undefined) throw new Error(`${what} is in doubt, and nothing is started from it: ${toldBy(thing.doubtful)}`);
}
