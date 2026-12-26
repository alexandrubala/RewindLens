import type { Counterfactual, RehearsalResult } from "../causal/diagnosis.ts";
import { carriedOn, isIntact, type DiagnosisReport } from "../causal/report.ts";
import { sha256 } from "../core/canonical.ts";
import { UsageError } from "../core/usage-error.ts";
import { unreviewedIn } from "./known.ts";
import { NOT_PUBLIC } from "./not-public.ts";

const NOTICE = "Written out of a private report field by field. The machines, processes, connections and the cluster it names are left out. It is no signed proof: the digest is that of the private report";

/**
 * What may be shown of a diagnosis: what was asked, what was found and how often, and that branches were what they had to
 * be, as counts. Every field is written here by name, and what is not named does not get out. Then the whole text is
 * searched for private values of this very report and for anything that looks like one, and refused when there is any.
 *
 * No filter knows a customer's name when it sees one. So this is what could be published, and `release` decides whether it is.
 */
export function publicationOf(report: DiagnosisReport) {
  const refuse = (why: string): never => {
    throw new UsageError(`nothing was published: ${why}`);
  };
  if (!isIntact(report)) return refuse("the report does not match its digests");
  // It becomes the name of a file, and no digest covers it.
  if (!isRunId(report.run?.id)) return refuse("its run has no usable id");
  if (Number.isNaN(Date.parse(report.run.startedAt)) || (report.run.live !== undefined && !isRunId(report.run.live.memoryProof.runId))) return refuse("its run has no usable date or smoke test");
  const { run, body, evidence, digest } = report;
  if (!body.cleanedUp || evidence.cleanup.left.length > 0) return refuse("the run left something behind, and its report names it");
  const { captured, search } = body;
  const { id, title, synthetic, appSha256, oracleSha256, guestSha256, adapter } = body.incident;
  const trace = body.trace;
  const { counterfactuals } = evidence;
  const different = (values: readonly (string | null)[]) => new Set(values.filter((value) => value !== null)).size;
  const rehearsal = ({ pass, reproduces, failedChecks, skipped, error }: RehearsalResult) => ({ pass, reproduces, failedChecks: failedChecks.map(({ id }) => id), skipped, gaveAnAnswer: error === null });
  const replay = ({ run: number, purpose, removed, verdict, reason, broken, startedAsCaptured, ms }: Counterfactual) => ({ run: number, purpose, removed, verdict, reason, broken, startedAsCaptured, ms });

  const publication = {
    schema: "rewind.public-diagnosis/1",
    notice: NOTICE,
    source: { runId: run.id, startedAt: run.startedAt, durationMs: run.durationMs, digest },
    provider: { label: body.provider.label, live: body.provider.live, capturesMemory: body.provider.capturesMemory },
    ...(run.live === undefined ? {} : { smokeTest: run.live.memoryProof.runId }),
    forks: body.forks,
    incident: { id, title, synthetic, appSha256, oracleSha256, guestSha256, ...(adapter === undefined ? {} : { adapter }) },
    trace: {
      schema: trace.schema, incident: trace.incident, title: trace.title, seed: trace.seed, failure: { invariant: trace.failure.invariant, subject: trace.failure.subject, found: trace.failure.found },
      events: trace.events.map((event) => ({ id: event.id, action: event.action, deps: event.deps, args: event.args })),
    },
    captured: captured === null ? null : { suspended: captured.suspended, checks: captured.checks.map(({ id, pass }) => ({ id, pass })), continuity: captured.continuity ?? [] },
    settings: body.settings,
    search,
    claim: body.claim,
    timeline: body.timeline,
    freshStart: body.reset,
    unrepaired: body.unrepaired === null ? null : { sound: body.unrepaired.sound },
    interventions: body.interventions.map((each) => ({
      id: each.id, title: each.title, hypothesis: each.hypothesis, provenance: each.provenance, verdict: each.verdict,
      witness: rehearsal(each.witness), recorded: rehearsal(each.recorded), ordinary: rehearsal(each.ordinary), cleanRoom: rehearsal(each.cleanRoom),
    })),
    isolation: body.isolation,
    branches: {
      replays: counterfactuals.length,
      mostAtOnce: evidence.mostBranchesAtOnce,
      machines: different(counterfactuals.map(({ branch }) => branch.id)),
      disks: different(counterfactuals.map(({ branch }) => branch.disk)),
      startedAsCaptured: counterfactuals.filter((each) => each.startedAsCaptured).length,
      inTheSourcesProcess: counterfactuals.filter(({ instance }) => instance !== null && instance === evidence.sourceInstance).length,
      continuity: carriedOn(report),
      removed: evidence.cleanup.removed.length,
      left: evidence.cleanup.left.length,
    },
    replays: counterfactuals.map(replay),
    outcome: body.outcome,
    problems: body.problems,
  };

  const text = JSON.stringify(publication);
  for (const [what, form] of NOT_PUBLIC) if (form.test(text)) return refuse(`it would hold ${what}`);
  if (privateValues(report).some((value) => text.includes(value))) return refuse("it would hold the name of a machine, a process or a cluster of this run");
  return publication;
}

export const isRunId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9-]{0,79}$/.test(id);

export interface Release {
  /** The whole file, as it may be written. */
  readonly text: string;
  readonly digest: string;
  /** Why somebody has to read it first. None when all of its words are this repository's own. */
  readonly unreviewed: readonly string[];
  readonly released: boolean;
}

/**
 * Lets a publication out by itself only when every word in it is known to be synthetic. Anything else somebody has to have
 * read: `reviewed` is the digest of the very text they read, so it speaks for no other. A review does not get past
 * `publicationOf`, which refuses what looks private in any case.
 */
export function release(report: DiagnosisReport, reviewed?: string): Release {
  const text = `${JSON.stringify(publicationOf(report), null, 2)}\n`;
  const digest = sha256(text);
  if (reviewed !== undefined && reviewed !== digest) throw new UsageError(`nothing was published: --reviewed names another text than this one, whose digest is ${digest}`);
  const unreviewed = unreviewedIn(report);
  return { text, digest, unreviewed, released: unreviewed.length === 0 || reviewed === digest };
}

function privateValues({ run, evidence }: DiagnosisReport): string[] {
  const named = evidence.counterfactuals.flatMap(({ branch, instance, cleanup }) => [branch.id, branch.disk, instance, ...cleanup.removed]);
  const live = run.live === undefined ? [] : [run.live.apiSha256, run.live.build, run.live.memoryProof.digest];
  const continuity = Object.values(evidence.sourceContinuity ?? {}).map((value) => (typeof value === "string" ? value : null));
  // A short one, such as the number of a transaction, stands in any text by chance. None of the fields written above holds one.
  return [...named, evidence.sourceInstance, ...evidence.cleanup.removed, ...live, ...continuity].filter((value): value is string => value !== null && value.length >= 8);
}
