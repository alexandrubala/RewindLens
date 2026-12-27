import { canonicalJson } from "../core/canonical.ts";
import { asLines } from "../core/visible.ts";
import { describeFailure, titleOf } from "../causal/diagnosis.ts";
import { signerOf } from "../experiment/report.ts";
import { changedParts, figuresOf, type HOLDS, type Inspection, type PreparedBenchmarkBody, type PreparedBenchmarkEvidence } from "./prepared.ts";
import { equivalence, measurements, type Sealed } from "./report.ts";
import { ARMS, type Arm } from "./sample.ts";

export type PreparedBenchmarkReport = Sealed<PreparedBenchmarkBody, PreparedBenchmarkEvidence>;

/** Whether every figure follows from the raw samples and the two times beside them. */
export function followsFromPrepared({ body, evidence }: PreparedBenchmarkReport): boolean {
  const { summary, resources, amortized, comparison } = evidence;
  return canonicalJson({ summary, resources, amortized, comparison }) === canonicalJson(figuresOf(body, evidence));
}

const ms = (value: number | null) => (value === null ? "-" : value.toFixed(value < 100 ? 1 : 0));

/** What was found of the files on the disk, which is another thing than what the cluster says of the disk. */
function holdingOf(inspection: Inspection | null | undefined): string[] {
  if (inspection?.contents?.after == null) return [];
  const { before, after } = inspection.contents;
  const how = `${after.files} files with ${after.bytes} bytes, read by machines that booted copies of it, in ${ms(before.ms)} and ${ms(after.ms)} ms that are in neither arm. The first reading may have brought all of it to a worker's own disk: not to be set beside a run without one`;
  return [`             What it holds ${changedParts(before, after) === null ? "is what it held before the first sample" : "HAS CHANGED since before the first sample"}: ${how}`];
}

export function formatPrepared({ run, body, digest, evidence }: PreparedBenchmarkReport): string {
  const { trace, settings, plans, holds, provider } = body;
  const { preparation, removal, resources, amortized, comparison, samples } = evidence;
  const { disk } = preparation;
  const lengthOf = (workload: number | null) => (workload === null ? "" : `${workload}: `);
  const armOf = (arm: Arm, { once, kept, again }: (typeof HOLDS)[Arm]) =>
    [["once", once], ["kept", kept], ["each time", again]].map(([when, things], index) => `${(index === 0 ? `Arm ${arm}` : "").padEnd(13)}${(when as string).padEnd(11)}${things!.length === 0 ? "nothing" : (things as string[]).join(", ")}`);
  const out = [
    `RewindLens benchmark on a prepared disk${provider.live ? "" : ", NOT LIVE"}`,
    `Provider     ${provider.label}`,
    ...(run.live === undefined ? [] : [`Memory       shown by smoke test ${run.live.memoryProof.runId}, on build ${run.live.build}${signerOf(run.live.memoryProof)}`]),
    `Incident     ${titleOf(body)}, ${describeFailure(trace.failure)}, seed ${trace.seed}`,
    ...(holds === null
      ? ["Boot disk    none. There are no disks here, so nothing was prepared or copied, and every fork is a new process that is warmed up again"]
      : [
          disk === null ? "Boot disk    NOT PREPARED" : `Boot disk    ${disk.id}, made once from ${run.image?.reference ?? disk.reference}, ${disk.digest ?? "of which the cluster gave no digest"}`,
          "             Both arms boot copies of it. No machine is given the disk itself",
          ...(disk?.pinned === undefined ? [] : [`             PINNED: all of it was on ${disk.pinned.workers} ${disk.pinned.workers === 1 ? "worker" : "workers"} before the first sample. Not to be set beside a run without a pin`]),
          ...(evidence.inspection?.problem !== null ? [] : [`             Afterwards it was as it was made, by what the cluster says of it. ${evidence.inspection.contentsCompared ? "That says nothing of what it holds" : "What it holds was not compared"}`]),
          ...holdingOf(evidence.inspection),
          `Preparation  ${ms(preparation.ms)} ms, once. Removing the disk took ${ms(removal.ms)} ms, once. Neither is in the totals below`,
          ...ARMS.flatMap((arm) => armOf(arm, holds[arm])),
        ]),
    `Samples      ${settings.pairs} pairs for each length, taking turns in going first, ${settings.parallel} replays at once in both arms`,
    ...measurements(plans, evidence.summary, { start: ["pristine-copy", "disk copy"], fork: ["disk-copy", "disk copy"] }),
    "",
    `No median or mean from fewer than ${settings.medianFrom} pairs, and no p95 from fewer than ${settings.p95From} values`,
    equivalence(body, evidence),
  ];
  for (const used of resources) {
    out.push(
      `Made         ${lengthOf(used.workload)}${used.arm}, ${used.samples} samples, ${used.replays} replays: ${used.machinesBooted} booted, ${used.warmUps} warm-ups, ${used.pointsCaptured} captures, ${used.machinesForked} ${body.forks === "memory" ? "forked from memory" : "forks rebuilt"}`,
      `             disks: ${used.copiesOfPreparedDisk} copies of the prepared one, ${used.copiesOfPointDisk} of a point's, ${used.disksFromImage} from the image. At most ${used.mostMachinesAtOnce} machines at once, ${used.sourcesKept === 0 ? "no source kept" : "the source among them"}`,
    );
  }
  if (amortized.length > 0) out.push("Amortized    mean wall time, with all of the preparation and removal charged to each arm at each length");
  for (const each of amortized) {
    out.push(`             ${lengthOf(each.workload)}${each.arm} ${ms(each.perReplayMs)} ms a replay, ${ms(each.perSampleMs)} ms a sample. Without preparation and removal ${ms(each.perReplayWithoutSharedMs)} ms a replay`);
  }
  if (comparison.withheld !== null) out.push(`Comparison   withheld: ${comparison.withheld}`);
  for (const found of comparison.workloads) {
    for (const pair of found.each) out.push(`Pair ${String(pair.pair).padEnd(8)}${lengthOf(found.workload)}fork ${ms(pair.forkMs)} ms, restart ${ms(pair.restartMs)} ms, ${pair.first} went first`);
    out.push(
      `Comparison   ${lengthOf(found.workload)}by the median of ${found.pairs} pairs, restart took ${found.medianPairedRestartOverFork} times as long as fork, ${ms(Math.abs(found.medianRestartMinusForkMs))} ms ${found.medianRestartMinusForkMs < 0 ? "less" : "more"}. Fork was faster in ${found.pairsWonByFork} of ${found.pairs}`,
      `             ${found.amortizedRestartOverFork} times as long with preparation and removal charged to both`,
    );
  }
  if (comparison.workloads.length > 0) out.push("             Measured for this trace, on this cluster, at this time. It promises nothing for others");
  const removed = evidence.planning.removed + samples.flatMap((sample) => [...sample.cleanup.removed, ...sample.replays.flatMap((each) => each.cleanup.removed)]).length + evidence.cleanup.removed.length + removal.removed.length;
  out.push(
    `Cleanup      ${removed} removed, ${evidence.cleanup.left.length + removal.left.length} left`,
    `Outcome      ${body.outcome.toUpperCase()}${provider.live ? "" : ", not live"}`,
    ...body.problems.map((problem) => `  - ${problem}`),
    `Digest       ${digest}`,
  );
  return asLines(out);
}
