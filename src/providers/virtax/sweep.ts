import type { Client, Machine } from "virtax";
import type { CleanupReceipt } from "../provider.ts";
import { CallFailed, isMissing, type Calls } from "./calls.ts";

export type Kind = "machine" | "point" | "disk" | "network";

export interface Labelled {
  readonly id: string;
  readonly name?: string | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
  /** A disk that a point holds. It goes with its point, and cannot go before it. */
  readonly frozen?: boolean | undefined;
}

export interface SweepOptions {
  readonly client: Client;
  /** With a budget of its own: what the run has used up is no reason to leave machines behind. */
  readonly calls: Calls;
  /** All of them have to be on a thing before it is touched. */
  readonly labels: Readonly<Record<string, string>>;
  /** Longest wait for one machine to stop. */
  readonly waitMs: number;
  /** Told of everything of the run that the cluster lists, before any of it is removed. */
  readonly seen?: (kind: Kind, thing: Labelled) => void;
}

/** What is asked of the cluster for one kind of thing. */
interface Way {
  readonly list: () => Promise<Labelled[]>;
  readonly remove: (thing: Labelled) => Promise<unknown>;
}
const way = <Thing extends Labelled>(list: () => Promise<Thing[]>, remove: (thing: Thing) => Promise<unknown>): Way => ({ list, remove: remove as Way["remove"] });

/**
 * Removes what carries the labels of a run, and `wanted` picks from that. It goes by what the cluster lists and not by what a
 * run remembers, so a machine whose creation gave no answer is found too. The labels are looked at again on each thing, since a
 * server that ignored the filter must not cost anyone a machine. At the end the cluster is asked once more, and what it still
 * lists is reported as left. A list that could not be had is reported as well: nothing is called gone because nobody could look.
 */
export async function sweep({ client, calls, labels, waitMs, seen }: SweepOptions, wanted: (kind: Kind, thing: Labelled) => boolean): Promise<CleanupReceipt> {
  const removed: string[] = [];
  const left = new Map<string, string>();
  const stop = async (machine: Machine) => {
    const limit = AbortSignal.timeout(waitMs);
    await client.machine.stop(machine, { force: true, wait: true, signal: limit }).catch((error: unknown) => {
      throw limit.aborted ? new Error(`it did not stop within ${waitMs} ms`) : error;
    });
  };
  const ways: Readonly<Record<Kind, Way>> = {
    machine: way(
      () => client.machine.list({ labels }),
      async (machine) => {
        // A machine its worker cannot start is `stopped` and still wanted `running`: it has to be stopped as well.
        if (machine.phase !== "stopped" || machine.wanted !== "stopped") await calls.ask("machine.stop", () => stop(machine), waitMs);
        await calls.ask("machine.remove", () => client.machine.remove(machine));
      },
    ),
    point: way(() => client.point.list({ labels }), (point) => calls.ask("point.remove", () => client.point.remove(point))),
    disk: way(() => client.disk.list({ labels }), (disk) => calls.ask("disk.remove", () => client.disk.remove(disk))),
    network: way(() => client.network.list({ labels }), (network) => calls.ask("network.remove", () => client.network.remove(network))),
  };

  const own = async (kind: Kind): Promise<Labelled[]> => {
    try {
      const listed = await calls.ask(`${kind}.list`, ways[kind].list);
      const labelled = listed.filter((thing) => Object.entries(labels).every(([label, value]) => thing.labels?.[label] === value));
      for (const thing of labelled) if (thing.frozen !== true) seen?.(kind, thing);
      return labelled.filter((thing) => wanted(kind, thing));
    } catch (error) {
      left.set(`any ${kind} labelled ${Object.entries(labels).map((each) => each.join("=")).join(" and ")}`, whyOf(error));
      return [];
    }
  };

  // In this order, since a machine holds its disk and its network, and a point holds the disks that it froze.
  for (const kind of ["machine", "point", "disk", "network"] as const) {
    for (const thing of await own(kind)) {
      if (thing.frozen === true) continue;
      try {
        await ways[kind].remove(thing);
        removed.push(thing.id);
      } catch (error) {
        // Gone already, as after a removal whose answer was lost.
        if (isMissing(error)) removed.push(thing.id);
        else left.set(thing.id, whyOf(error));
      }
    }
  }
  for (const kind of ["machine", "point", "disk", "network"] as const) {
    for (const { id } of await own(kind)) {
      if (!left.has(id)) left.set(id, `the cluster still lists this ${kind} after its removal`);
    }
  }
  return { removed: removed.filter((id) => !left.has(id)), left: [...left].map(([id, why]) => ({ id, why })) };
}

/** What the cluster said, and not how often it was asked: that is in the events. */
function whyOf(error: unknown): string {
  if (error instanceof CallFailed) return error.record.message ?? error.message;
  return error instanceof Error ? error.message : String(error);
}
