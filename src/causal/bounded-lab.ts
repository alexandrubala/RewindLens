import { inTime, orAfter, PATIENCE_MS, type Deadline } from "../core/deadline.ts";
import type { CleanupReceipt } from "../providers/provider.ts";
import type { Lab } from "./lab.ts";

/** For removing things, whatever the work before it has used up. A cluster's own limit for it is shorter, so that one speaks first. */
export const REMOVAL_MS = 330_000;
const TOO_SLOW = (ms: number): CleanupReceipt => ({ removed: [], left: [{ id: "unknown", why: `removing things came to no end within ${ms} ms` }] });

export interface Bounds {
  /** How long after the end a lab is still waited for, which should have given up by itself. */
  readonly patienceMs?: number;
  readonly removalMs?: number;
}

/** Removes things in a time of its own. Never rejects for being late: that is in the receipt. */
export const removing = (work: Promise<CleanupReceipt>, removalMs = REMOVAL_MS): Promise<CleanupReceipt> => orAfter(work, removalMs, () => TOO_SLOW(removalMs));

/**
 * The same lab for as long as there is time, and only to be removed after that. Nothing is begun late, and no command in a machine
 * gets longer than there is left.
 *
 * A lab that knows of the deadline ends its own calls, and tells of each what became of it. This is for one that does not, or
 * that hangs. It is given up then, and that stops nothing: a machine may still be made that nobody waits for. So what was being
 * made is asked for once more when all is removed, and unless its making has come to an end by then, it is left.
 */
export function withinTime(lab: Lab, deadline: Deadline, { patienceMs = PATIENCE_MS, removalMs = REMOVAL_MS }: Bounds = {}): Lab {
  /** By name, what was given up while it was being made. */
  const making = new Map<string, Promise<unknown>>();
  const make = <Made>(what: string, name: string, work: () => Promise<Made>) =>
    inTime(deadline, what, work, { patienceMs, abandoned: (late) => void making.set(name, late.then(() => making.delete(name), () => making.delete(name))) });

  async function removed(concerned: (name: string) => boolean, work: () => Promise<CleanupReceipt>): Promise<CleanupReceipt> {
    const receipt = await removing(work(), removalMs);
    const open = () => [...making].filter(([name]) => concerned(name));
    // Whoever was making it may only now see that it is gone.
    if (open().length > 0) await orAfter<unknown>(Promise.all(open().map(([, settled]) => settled)), patienceMs, () => null);
    return { removed: receipt.removed, left: [...receipt.left, ...open().map(([name]) => ({ id: name, why: "it was still being made when its time was up, and nothing says that this has ended. So it may come yet" }))] };
  }

  return {
    info: lab.info,
    forks: lab.forks,
    ...(lab.adapter === undefined ? {} : { adapter: lab.adapter }),
    start: (name, app) => make(`starting ${name}`, name, () => lab.start(name, app)),
    capture: (branch, name) => make(`capturing ${branch.name}`, name, () => lab.capture(branch, name)),
    fork: (point, name) => make(`forking ${name}`, name, () => lab.fork(point, name)),
    send: (branch, job, timeoutMs) => inTime(deadline, `the replay in ${branch.name}`, () => lab.send(branch, job, Math.max(1, Math.min(timeoutMs, Math.ceil(deadline.left())))), { patienceMs }),
    release: (name) => removed((each) => each === name, () => lab.release(name)),
    cleanup: () => removed(() => true, () => lab.cleanup()),
  };
}
