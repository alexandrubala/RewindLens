import { setTimeout as sleep } from "node:timers/promises";
import type { Client, DiskId, Machine, MachineId, NetworkId, PointId } from "virtax";
import { mapLimit } from "../../core/pool.ts";
import type { CleanupReceipt } from "../provider.ts";
import { CallFailed, isMissing, isNoSuch, type Calls } from "./calls.ts";

export type Kind = "machine" | "point" | "disk" | "network";

/** In this order, since a machine holds its disk and its network, and a point holds the disks that it froze. */
export const KINDS = ["machine", "point", "disk", "network"] as const;

export interface Labelled {
  readonly id: string;
  readonly name?: string | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
  /** A disk that a point holds. It goes with its point, and cannot go before it. */
  readonly frozen?: boolean | undefined;
}

/** Something that a journal knows by its id. */
export interface Known {
  readonly kind: Kind;
  readonly id: string;
}

export interface SweepOptions {
  readonly client: Client;
  /** With a budget of its own: what the run has used up is no reason to leave machines behind. */
  readonly calls: Calls;
  /** All of them have to be on a thing before it is touched. */
  readonly labels: Readonly<Record<string, string>>;
  /** Longest wait for one machine to stop. */
  readonly waitMs: number;
  /** How long a thing is asked for again that is still there after it was removed. */
  readonly settleMs: number;
  /** Told of everything of the run that the cluster lists, before any of it is removed. */
  readonly seen?: (kind: Kind, thing: Labelled) => void;
  /** What was made and is not known to be gone. Each is asked for by its id, whether a list has it or not. */
  readonly known: readonly Known[];
}

export interface Swept extends CleanupReceipt {
  /** Not removed here, and not there: the cluster said so of each, asked by its id. */
  readonly gone: readonly string[];
}

/** What is asked of the cluster for one kind of thing. */
interface Way {
  readonly list: () => Promise<Labelled[]>;
  readonly remove: (thing: Labelled) => Promise<unknown>;
}
const way = <Thing extends Labelled>(list: () => Promise<Thing[]>, remove: (thing: Thing) => Promise<unknown>): Way => ({ list, remove: remove as Way["remove"] });

export const carries = (thing: Labelled, labels: Readonly<Record<string, string>>): boolean => Object.entries(labels).every(([label, value]) => thing.labels?.[label] === value);

/**
 * One thing by its id, or null when the cluster says that it has none such. Everything else is a failure, and says nothing of
 * whether it is there.
 */
export async function lookAt(client: Client, calls: Pick<Calls, "ask">, { kind, id }: Known): Promise<Labelled | null> {
  const get: Readonly<Record<Kind, () => Promise<Labelled>>> = {
    machine: () => client.machine.get(id as MachineId),
    point: () => client.point.get(id as PointId),
    disk: () => client.disk.get(id as DiskId),
    network: () => client.network.get(id as NetworkId),
  };
  // Taken for an answer inside the call, or every removal that went well would be written down as a call that failed.
  const found = await calls.ask(`${kind}.get`, () => get[kind]().catch((error: unknown) => {
    if (isNoSuch(error, kind, id)) return null;
    throw error;
  }));
  if (found !== null && found.id !== id) throw new Error(`the cluster was asked for ${id} and answered with ${found.id}`);
  return found;
}

/**
 * Removes what carries the labels of a run, and `wanted` picks from that. It goes by what the cluster lists, so a machine whose
 * creation gave no answer is found too, and by what is known from its making, since a list can leave something out. The labels are
 * looked at again on each thing: a server that ignored the filter must not cost anyone a machine, and neither must a wrong id.
 *
 * Nothing is called gone because a list does not have it, or because its removal was answered. Each is asked for by its id at the
 * end, and only "no such machine" and the like counts. Whatever else comes back, no answer included, is reported as left. So is
 * a list that could not be had.
 */
export async function sweep({ client, calls, labels, waitMs, settleMs, seen, known }: SweepOptions, wanted: (kind: Kind, thing: Labelled) => boolean): Promise<Swept> {
  const removed: Known[] = [];
  const gone = new Set<string>();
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
      const labelled = listed.filter((thing) => carries(thing, labels));
      for (const thing of labelled) if (thing.frozen !== true) seen?.(kind, thing);
      return labelled.filter((thing) => wanted(kind, thing));
    } catch (error) {
      left.set(`any ${kind} labelled ${Object.entries(labels).map((each) => each.join("=")).join(" and ")}`, whyOf(error));
      return [];
    }
  };
  /** What is known and was not listed. It is only touched when it still says that it is this run's. */
  const unlisted = async (kind: Kind, listed: readonly Labelled[]): Promise<Labelled[]> => {
    const missing = known.filter((each) => each.kind === kind && !listed.some(({ id }) => id === each.id));
    const found = await mapLimit(missing, ASKED_AT_ONCE, async ({ id }) => {
      try {
        const thing = await lookAt(client, calls, { kind, id });
        if (thing === null) gone.add(id);
        else if (carries(thing, labels)) return thing;
        else left.set(id, `this ${kind} is there and does not carry the labels of the run any more, so it was left alone`);
      } catch (error) {
        left.set(id, `the cluster does not list this ${kind}, and whether it is gone is not known: ${whyOf(error)}`);
      }
      return undefined;
    });
    return found.filter((thing) => thing !== undefined);
  };

  for (const kind of KINDS) {
    const listed = await own(kind);
    for (const thing of [...listed, ...(await unlisted(kind, listed))]) {
      if (thing.frozen === true) continue;
      try {
        await ways[kind].remove(thing);
        removed.push({ kind, id: thing.id });
      } catch (error) {
        // Gone already, as after a removal whose answer was lost. Whether that is so is asked below.
        if (isMissing(error)) removed.push({ kind, id: thing.id });
        else left.set(thing.id, whyOf(error));
      }
    }
  }
  for (const kind of KINDS) {
    for (const { id } of await own(kind)) {
      if (!left.has(id)) left.set(id, `the cluster still lists this ${kind} after its removal`);
    }
  }
  const ids = new Set(removed.map(({ id }) => id));
  const toConfirm = [...removed, ...known.filter(({ id }) => !ids.has(id) && !gone.has(id))].filter(({ id }) => !left.has(id));
  await mapLimit(toConfirm, ASKED_AT_ONCE, async (each) => {
    try {
      const until = performance.now() + settleMs;
      for (let pause = 100; (await lookAt(client, calls, each)) !== null; pause = Math.min(pause * 2, 1000)) {
        if (performance.now() + pause > until) return void left.set(each.id, `this ${each.kind} is still there after its removal, though the cluster does not list it`);
        await sleep(pause);
      }
      if (!ids.has(each.id)) gone.add(each.id);
    } catch (error) {
      left.set(each.id, `whether this ${each.kind} is gone is not known: ${whyOf(error)}`);
    }
  });
  return { removed: removed.map(({ id }) => id).filter((id) => !left.has(id)), gone: [...gone], left: [...left].map(([id, why]) => ({ id, why })) };
}

/** How many things are asked for side by side. */
const ASKED_AT_ONCE = 8;

/** What the cluster said, and not how often it was asked: that is in the events. */
function whyOf(error: unknown): string {
  if (error instanceof CallFailed) return error.record.message ?? error.message;
  return error instanceof Error ? error.message : String(error);
}
