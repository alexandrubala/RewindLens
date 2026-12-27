import type { Size } from "../providers/virtax/capacity.ts";

const GiB = 1024 ** 3;

/** What is held for as long as a thing is there. The bytes are what things may grow to, and not what they take up: nobody says that. */
export const HELD = ["machines", "snapshots", "disks", "cpus", "memoryBytes", "storageBytes"] as const;
export type Amounts = Readonly<Record<(typeof HELD)[number], number>>;

export interface Limits extends Amounts {
  /** Jobs that have something reserved, those included whose things could not be shown to be gone. */
  readonly jobs: number;
  readonly queued: number;
  /** Machines that one job may make in all, one after the other. */
  readonly forks: number;
  readonly jobMs: number;
  /** How long a job waits for its turn before it is given up. */
  readonly queuedMs: number;
}

/** What a disk made from an image may hold at least, by the vendor's documents. */
const DISK_BYTES = 10 * GiB;

/** For all tenants together, and for one. Small on purpose: whoever wants more has to say so. */
export const ALL_TENANTS: Limits = { machines: 16, snapshots: 4, disks: 24, cpus: 16, memoryBytes: 16 * GiB, storageBytes: 300 * GiB, jobs: 4, queued: 100, forks: 1000, jobMs: 600_000, queuedMs: 3_600_000 };
export const ONE_TENANT: Limits = { machines: 6, snapshots: 1, disks: 8, cpus: 6, memoryBytes: 6 * GiB, storageBytes: 100 * GiB, jobs: 1, queued: 10, forks: 500, jobMs: 300_000, queuedMs: 1_800_000 };

/** The source, the branch that is left alone, and those at work. */
const BESIDE = 2;

const amounts = (of: Partial<Amounts>): Amounts => Object.fromEntries(HELD.map((what) => [what, of[what] ?? 0])) as Amounts;
export const machineOf = ({ cpus, memoryBytes }: Size): Amounts => amounts({ machines: 1, disks: 1, cpus, memoryBytes, storageBytes: DISK_BYTES });
/** All of the memory and a frozen disk. */
export const snapshotOf = ({ memoryBytes }: Size): Amounts => amounts({ snapshots: 1, disks: 1, storageBytes: DISK_BYTES + memoryBytes });

/** The most that a job holds at any one moment. All of it is reserved before the first thing is made. */
export function needOf(size: Size, parallel: number): Amounts {
  const [machine, snapshot] = [machineOf(size), snapshotOf(size)];
  return Object.fromEntries(HELD.map((what) => [what, machine[what] * (parallel + BESIDE) + snapshot[what]])) as Amounts;
}

/** Which of them would be exceeded, or null. */
export const beyond = (limits: Amounts, held: Amounts, more: Amounts): string | null => HELD.find((what) => !(held[what] + more[what] <= limits[what])) ?? null;

export function assertLimits(limits: Limits): Limits {
  for (const [name, value] of Object.entries(limits)) if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`the limit ${name} has to be a whole number of at least 0, and not ${value}`);
  return limits;
}
