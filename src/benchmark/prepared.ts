import { removing } from "../causal/bounded-lab.ts";
import { digestOf } from "../core/canonical.ts";
import { Deadline, inTime } from "../core/deadline.ts";
import { onTape, type Emit } from "../experiment/events.ts";
import type { CleanupReceipt } from "../providers/provider.ts";
import { benchmark, overtimeOf, type BenchmarkBody, type BenchmarkEvidence, type BenchmarkOptions, type LabSource } from "./benchmark.ts";
import { amortize, comparePairs, resourcesOf, type Amortized, type PairedComparison, type ResourcesUsed } from "./prepared-figures.ts";
import type { Arm, Sample } from "./sample.ts";
import { tenth } from "./statistics.ts";
import { summarize } from "./summary.ts";

/** The disk that every machine started anew boots a copy of, in both arms. No machine is given the disk itself. */
export interface PreparedDisk {
  readonly id: string;
  readonly name: string;
  /** It is found and removed by this. The machines carry another one, so that their cleanup leaves it alone. */
  readonly label: string;
  /** What the cluster says it was made from, where it says so. */
  readonly reference: string | null;
  readonly digest: string | null;
  readonly sizeBytes: number;
  /** Of the image's variant that it was made of, where the cluster says so. Earlier reports do not have it. */
  readonly architecture?: string | null;
  /** Only where that was asked for: how long it took until every worker had all of it, which is in the time of the preparation. */
  readonly pinned?: { readonly ms: number; readonly workers: number };
}

/**
 * What the cluster is asked of the disk after all the copying. That is what it says of the disk, and not what the disk holds: the
 * SDK has no digest of that. Whether that was compared as well is said apart from it, in `contentsCompared`.
 */
export const LOOKED_AT = ["listed under its label", "used by nothing", "ready", "not frozen", "not in doubt", "size", "architecture", "image"] as const;

export interface Inspection {
  readonly problem: string | null;
  readonly lookedAt: readonly string[];
  /** Whether what the disk holds was read before the first sample and after the last, and compared. Only where that was asked for. */
  readonly contentsCompared: boolean;
  /** Both readings, in the time of neither arm nor of the preparation. */
  readonly contents?: { readonly before: DiskContents; readonly after: DiskContents | null };
}

/** What the files of a disk hold, by a digest for each entry of its root. It is no digest of the disk's blocks. */
export interface DiskContents {
  readonly files: number;
  readonly bytes: number;
  readonly parts: Readonly<Record<string, string>>;
  readonly ms: number;
}

/** Where two readings of a disk differ, or null. */
export function changedParts(before: DiskContents, after: DiskContents): string | null {
  const names = [...new Set([...Object.keys(before.parts), ...Object.keys(after.parts)])].sort();
  const changed = names.filter((name) => before.parts[name] !== after.parts[name]);
  return changed.length === 0 ? null : `the prepared disk does not hold what it held before the first sample. It differs in ${changed.join(", ")}`;
}

/** Labs whose machines boot copies of one disk, which is made before the first of them and removed after the last. */
export interface PreparedSource extends LabSource {
  /** Makes the disk, once. Null where there are no disks, as on MOCK. */
  prepare(): Promise<PreparedDisk | null>;
  /** What is wrong with the disk after all the copying, or null. */
  inspect(): Promise<string | null>;
  /** Reads what the disk holds, by a machine that boots a copy of it. Not there unless it was asked for. */
  readonly contents?: ((name: string) => Promise<DiskContents>) | undefined;
  /** Also after `prepare` failed. */
  remove(): Promise<CleanupReceipt>;
}

/** What an arm makes once, what it holds on to, and what it makes again. It is the whole difference between the two. */
export const HOLDS: Readonly<Record<Arm, { readonly once: readonly string[]; readonly kept: readonly string[]; readonly again: readonly string[] }>> = {
  fork: {
    once: ["a copy of the prepared disk", "a source machine booted from it", "the warm-up", "a capture of its memory and disk"],
    kept: ["the source machine", "the captured point"],
    again: ["a copy of the point's disk", "a machine that carries on from the point's memory"],
  },
  restart: {
    once: [],
    kept: [],
    again: ["a copy of the prepared disk", "a machine booted from it", "the warm-up"],
  },
};

export interface PreparedBenchmarkBody extends Omit<BenchmarkBody, "schema"> {
  readonly schema: "rewind.prepared-benchmark/1";
  /** Null where there are no disks. */
  readonly bootDisk: (Pick<PreparedDisk, "reference" | "digest"> & { readonly pinned?: true; readonly readWhole?: true }) | null;
  /** Null where a fork is no fork of memory. */
  readonly holds: typeof HOLDS | null;
}

export interface PreparedBenchmarkEvidence extends Omit<BenchmarkEvidence, "comparison"> {
  /** Done once, before anything else, and in the time of neither arm. */
  readonly preparation: { readonly ms: number; readonly disk: PreparedDisk | null };
  /** Null where there is no disk. Earlier reports do not have it, and looked at less. */
  readonly inspection?: Inspection | null;
  /** Done once, after everything else, and in the time of neither arm. */
  readonly removal: { readonly ms: number } & CleanupReceipt;
  readonly resources: readonly ResourcesUsed[];
  readonly amortized: readonly Amortized[];
  readonly comparison: PairedComparison;
}

/**
 * The same benchmark, with machines that boot copies of one prepared disk: the source of the fork arm and every machine of
 * the restart arm. No sample asks for the image. Preparing the disk and removing it are timed by themselves. Never
 * rejects for what happens along the way.
 */
export async function preparedBenchmark({ source, ...options }: Omit<BenchmarkOptions, "source"> & { readonly source: PreparedSource }): Promise<{ body: PreparedBenchmarkBody; evidence: PreparedBenchmarkEvidence }> {
  const tape = onTape(options.emit);
  const { emit } = tape;
  const problems: string[] = [];
  let disk: PreparedDisk | null = null;
  let failure: Error | null = null;
  const deadline = options.deadline ?? new Deadline(options.maxMs, { overtimeMs: overtimeOf(options.maxMs) });
  let coming: Promise<unknown> | null = null;
  const began = performance.now();
  try {
    disk = await inTime(deadline, "preparing the disk", () => source.prepare(), { abandoned: (late) => (coming = late.catch(() => {}).finally(() => (coming = null))) });
  } catch (error) {
    failure = new Error(`the disk could not be prepared, so nothing was measured: ${messageOf(error)}`);
  }
  const preparation = { ms: tenth(performance.now() - began), disk };
  emit("preparation.finished", preparation);

  const read = async (name: string) => await inTime(deadline, "reading what the disk holds", () => source.contents!(name));
  let before: DiskContents | null = null;
  if (disk !== null && source.contents !== undefined) {
    try {
      before = await read("contents-before");
    } catch (error) {
      failure = new Error(`what the prepared disk holds could not be read, so nothing was measured: ${messageOf(error)}`);
    }
  }

  // The one that is told at the end is the outcome below, which knows of the disk as well.
  const quietly: Emit = (type, data, branch) => void (type !== "benchmark.finished" && emit(type, data, branch));
  const signals = [...(options.signal === undefined ? [] : [options.signal]), tape.signal];
  let inspection: Inspection | null = null;
  let measured: Awaited<ReturnType<typeof benchmark>>;
  let removal: PreparedBenchmarkEvidence["removal"];
  try {
    // Without a disk it is stopped before it makes anything, and still says for which trace and settings.
    measured = await benchmark({ ...options, deadline, source, emit: quietly, signal: failure === null ? AbortSignal.any(signals) : AbortSignal.abort(failure) });
    problems.push(...measured.body.problems);
    if (disk !== null) {
      const problem = await source.inspect().catch(messageOf);
      const after = before === null ? null : await read("contents-after").catch((error: unknown) => (problems.push(`what the prepared disk holds could not be read again, so it was not compared: ${messageOf(error)}`), null));
      const changed = before === null || after === null ? null : changedParts(before, after);
      inspection = { problem, lookedAt: LOOKED_AT, contentsCompared: after !== null, ...(before === null ? {} : { contents: { before, after } }) };
      problems.push(...[problem, changed].filter((each) => each !== null));
      const elsewhere = measured.evidence.samples.find(bootedElsewhere);
      if (elsewhere !== undefined) problems.push(`${elsewhere.arm}, pair ${elsewhere.pair}: a machine did not boot a copy of the prepared disk`);
    }
  } finally {
    // Whatever went wrong before, also where nobody expected it.
    const removalBegan = performance.now();
    const receipt = await removing(source.remove()).catch((error: unknown): CleanupReceipt => ({ removed: [], left: [{ id: "the prepared disk", why: messageOf(error) }] }));
    const late = coming === null ? [] : [{ id: "the prepared disk", why: "it was still being made when its time was up, so it may come yet" }];
    if (options.deadline === undefined) deadline.stop();
    removal = { ms: tenth(performance.now() - removalBegan), removed: receipt.removed, left: [...receipt.left, ...late] };
    emit("prepared-disk.removed", removal);
  }
  const { samples } = measured.evidence;
  if (removal.left.length > 0) problems.push("the prepared disk could not be removed");

  const conclude = (): PreparedBenchmarkBody => {
    const lost = tape.problem();
    const unique = [...new Set(lost === null ? problems : [...problems, lost])];
    return {
      ...measured.body,
      schema: "rewind.prepared-benchmark/1",
      bootDisk: disk === null ? null : { reference: disk.reference, digest: disk.digest, ...(disk.pinned === undefined ? {} : { pinned: true }), ...(before === null ? {} : { readWhole: true }) },
      holds: source.forks === "memory" ? HOLDS : null,
      outcome: unique.length === 0 ? measured.body.outcome : "inconclusive",
      problems: unique,
      cleanedUp: measured.body.cleanedUp && removal.left.length === 0,
    };
  };
  emit("benchmark.finished", { outcome: conclude().outcome, digest: digestOf(conclude()) });
  // Once more, since the last event can be the one that is lost.
  const body = conclude();
  return { body, evidence: { ...measured.evidence, preparation, inspection, removal, ...figuresOf(body, { samples, preparation, removal }) } };
}

/** All that is worked out from what was measured. `verify` does it again. */
export function figuresOf(body: PreparedBenchmarkBody, { samples, preparation, removal }: Pick<PreparedBenchmarkEvidence, "samples" | "preparation" | "removal">) {
  const shared = preparation.ms + removal.ms;
  return { summary: summarize(samples), resources: resourcesOf(samples), amortized: amortize(samples, shared), comparison: comparePairs(samples, body, shared) };
}

/** Whether the operations of a sample that counts say anything else than one copy of the prepared disk for each boot. */
function bootedElsewhere(sample: Sample): boolean {
  if (sample.problem !== null) return false;
  const [used] = resourcesOf([sample], [sample]);
  return used!.disksFromImage > 0 || used!.copiesOfPreparedDisk !== used!.machinesBooted;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
