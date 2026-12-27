import type { Client } from "virtax";
import { asLines } from "../core/visible.ts";

/** Something that carries the label of a run. Whether that run is over, nothing here can tell. */
export interface Labelled {
  readonly run: string;
  readonly type: "container" | "machine" | "point" | "disk" | "network";
  readonly id: string;
  readonly name: string;
  readonly state: string | null;
  /** Until when its run meant to need it at most, where its label says so. The cluster does nothing about it. */
  readonly expires?: string | null;
}

/** As in `VirtaxRun`, which cannot be loaded here without the SDK. */
const EXPIRES_LABEL = "forklab-expires";
const overdue = (expires: string | null | undefined, now: Date): boolean => typeof expires === "string" && Date.parse(expires) < now.getTime();

/**
 * Everything on a cluster that carries the label of a run, and nothing else. It only asks. The whole list is asked for, since
 * a label can be looked for only together with its value, and what has no such label is dropped here without a word.
 */
export async function labelledOn(client: Client, label: string): Promise<Labelled[]> {
  const [machines, points, disks, networks] = await Promise.all([client.machine.list(), client.point.list(), client.disk.list(), client.network.list()]);
  const of = (type: Labelled["type"], things: readonly { id: string; name?: string | undefined; labels?: Readonly<Record<string, string>> | undefined; phase?: string | undefined }[]): Labelled[] =>
    things.flatMap(({ id, name, labels, phase }) => (labels?.[label] === undefined ? [] : [{ run: labels[label], type, id, name: name ?? "", state: phase ?? null, expires: labels[EXPIRES_LABEL] ?? null }]));
  return [...of("machine", machines), ...of("point", points), ...of("disk", disks), ...of("network", networks)];
}

export function formatLabelled(found: readonly Labelled[], where: string, label: string, now = new Date()): string {
  if (found.length === 0) return `Nothing on ${where} carries the label ${label}`;
  const runs = [...new Set(found.map(({ run }) => run))].sort();
  return asLines([
    `${found.length} on ${where} ${found.length === 1 ? "carries" : "carry"} the label ${label}, of ${runs.length} ${runs.length === 1 ? "run" : "runs"}. Nothing was removed, and a run that is still going has some too`,
    ...runs.flatMap((run) => [`${label}=${run}`, ...found.filter((each) => each.run === run).map(({ type, id, name, state, expires }) => `  ${type.padEnd(9)}  ${id}${name === "" ? "" : `  ${name}`}${state === null ? "" : `  ${state}`}${overdue(expires, now) ? `  OVERDUE since ${expires}` : ""}`)]),
  ]);
}
