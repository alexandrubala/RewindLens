import { recount } from "../causal/recount.ts";
import { FRESH_STARTS, TESTS, type RehearsalResult } from "../causal/rehearsal.ts";
import { carriedOn, isIntact, type DiagnosisReport } from "../causal/report.ts";
import { sha256 } from "../core/canonical.ts";
import { personalIn } from "../core/personal.ts";
import { secretsIn } from "../core/secrets.ts";
import { UsageError } from "../core/usage-error.ts";
import { unreviewedIn, wordsReadOf } from "./known.ts";
import { NOT_PUBLIC } from "./not-public.ts";
import { args, count, digest, flag, instant, list, millis, nullable, oneOf, optional, Reading, said, shape, whole } from "./reading.ts";

const NOTICE = "Written out of a private report field by field. The machines, processes, connections and the cluster it names are left out. It is no signed proof: the digest is that of the private report";

const VERDICT = oneOf("reproduces", "clean", "other-failure", "invalid", "inconclusive");
const EVENTS = list(said("event"));
const FAILURE = shape({ invariant: said("invariant"), subject: said("subject"), found: whole });
const REASON = nullable(said("reason"));
const REHEARSAL = shape({ pass: flag, reproduces: flag, failedChecks: list(said("check")), skipped: list(said("rehearsed event")), gaveAnAnswer: flag, runs: optional(count) });
const WITHOUT = shape({ verdict: VERDICT, reason: REASON, skipped: EVENTS, runs: optional(count) });

/**
 * All that a published diagnosis can hold, at every depth. A field that is not named here does not get out. A field that is
 * named has to be what it is named as, or nothing gets out. And every text in it is either one that was read before, or keeps
 * the whole from being published until somebody has read it. So a new field is private until it is written down here.
 */
const PUBLICATION = shape({
  schema: oneOf("rewind.public-diagnosis/1"),
  notice: oneOf(NOTICE),
  source: shape({ runId: said("run id"), startedAt: instant, durationMs: millis, digest }),
  provider: shape({ label: said("provider"), live: flag, capturesMemory: flag }),
  smokeTest: optional(said("run id")),
  forks: oneOf("memory", "rebuilt"),
  incident: shape({ id: said("incident"), title: said("incident title"), synthetic: flag, appSha256: digest, oracleSha256: digest, guestSha256: digest, adapter: optional(said("adapter")) }),
  trace: shape({ schema: oneOf("rewind.trace/1"), incident: said("incident"), title: said("trace title"), seed: count, failure: FAILURE, events: list(shape({ id: said("event"), action: said("action"), deps: EVENTS, args })) }),
  captured: nullable(shape({ suspended: list(said("task")), checks: list(shape({ id: said("check"), pass: flag })), continuity: list(said("continuity")) })),
  settings: shape({ confirmRuns: count, maxRuns: count, maxMs: millis, exact: flag, confidence: optional(oneOf("strict")) }),
  search: nullable(
    shape({
      confirmed: flag,
      fullTrace: nullable(VERDICT),
      problem: nullable(said("search problem")),
      stopped: nullable(shape({ by: oneOf("budget", "time", "cancelled"), why: said("stopped") })),
      witness: nullable(EVENTS),
      reductions: list(shape({ by: oneOf("subset", "complement", "deletion", "exact"), from: count, to: EVENTS })),
      oneMinimal: shape({ proven: flag, missing: list(said("missing")), deletions: list(shape({ event: said("event"), removed: EVENTS, kept: EVENTS, verdict: VERDICT, runs: count, reason: REASON })) }),
      exact: nullable(
        shape({
          exhaustedThrough: whole, evaluated: count, inadmissible: count, unresolved: list(EVENTS), globalMinimum: flag,
          lengths: optional(list(shape({ events: count, admissible: count, ruledOut: count }))), missing: optional(list(said("missing"))),
        }),
      ),
    }),
  ),
  claim: oneOf("global-minimum", "1-minimal", "reproduces", "none"),
  timeline: nullable(list(shape({ id: said("event"), action: said("action"), applied: flag, why: nullable(said("refusal")), resumed: list(said("task")), notes: list(said("note")) }))),
  freshStart: nullable(shape({ strict: shape({ verdict: VERDICT, reason: REASON, runs: optional(count) }), lenient: WITHOUT, recorded: WITHOUT })),
  unrepaired: nullable(shape({ sound: flag, witness: optional(REHEARSAL), ordinary: optional(REHEARSAL), cleanRoom: optional(REHEARSAL) })),
  interventions: list(
    shape({
      id: said("repair"), title: said("repair title"), hypothesis: said("hypothesis"), provenance: said("provenance"), verdict: oneOf("fixes", "does-not-fix", "regression", "inconclusive"),
      witness: REHEARSAL, recorded: REHEARSAL, ordinary: REHEARSAL, cleanRoom: REHEARSAL,
    }),
  ),
  isolation: nullable(shape({ sourceUnchanged: flag, bystanderUnchanged: flag })),
  branches: shape({
    replays: count, mostAtOnce: count, machines: count, disks: count, startedAsCaptured: count, inTheSourcesProcess: count,
    continuity: nullable(shape({ marks: count, forks: count, same: count })), removed: count, left: count,
  }),
  replays: list(
    shape({
      run: count, purpose: oneOf("baseline", "confirm", "reduce", "recheck", "exact", "reset", "intervention", "control"), removed: EVENTS, verdict: VERDICT, reason: REASON,
      // Which replays were on one branch, and which observed the same, by numbers that mean nothing outside this list. With them anybody can count the claims again.
      branch: optional(nullable(count)), observation: optional(nullable(count)),
      // And what each rehearsal was of, so that the verdict on a repair can be made again from them as well.
      rehearsal: optional(shape({ repair: nullable(said("repair")), test: oneOf(...TESTS, ...FRESH_STARTS), failedChecks: nullable(list(said("check"))), skipped: nullable(list(said("rehearsed event"))) })),
      broken: nullable(list(FAILURE)), startedAsCaptured: nullable(flag), ms: shape({ fork: nullable(millis), replay: nullable(millis), release: nullable(millis) }),
    }),
  ),
  outcome: oneOf("diagnosed", "not-reproduced", "inconclusive"),
  problems: list(said("problem")),
});

export type Publication = ReturnType<typeof PUBLICATION>;

/**
 * What may be shown of a diagnosis: what was asked, what was found and how often, and that branches were what they had to
 * be, as counts. Then the whole text is searched for private values of this very report and for anything that looks like
 * one, and refused when there is any.
 *
 * No filter knows a customer's name when it sees one. So this is what could be published, and `release` decides whether it is.
 */
export const publicationOf = (report: DiagnosisReport): Publication => read(report).publication;

interface Read {
  readonly publication: Publication;
  /** Where in it there are texts that nobody is known to have read. */
  readonly unknown: readonly string[];
}

/** What is no diagnosis at all is refused like anything else, and in words that repeat nothing of it. */
function read(report: DiagnosisReport): Read {
  try {
    return readWhole(report);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError("nothing was published: the report does not have the shape of a diagnosis");
  }
}

function readWhole(report: DiagnosisReport): Read {
  const refuse = (why: string): never => {
    throw new UsageError(`nothing was published: ${why}`);
  };
  if (!isIntact(report)) return refuse("the report does not match its digests");
  // It becomes the name of a file, and no digest covers it.
  if (!isRunId(report.run?.id)) return refuse("its run has no usable id");
  if (report.run.live !== undefined && !isRunId(report.run.live.memoryProof.runId)) return refuse("its run has no usable smoke test");
  const { run, body, evidence, digest: source } = report;
  const strict = body.settings.confidence !== undefined;
  if (strict && recount(report).unfounded.length > 0) return refuse("the report claims what its own replays do not show");
  if (!body.cleanedUp || evidence.cleanup.left.length > 0) return refuse("the run left something behind, and its report names it");
  const { captured } = body;
  const { counterfactuals } = evidence;
  const different = (values: readonly (string | null)[]) => new Set(values.filter((value) => value !== null)).size;
  /** The names and digests themselves stay here. Each becomes the place where it came up first. */
  const numbered = (values: readonly (string | null)[]) => {
    const places = new Map([...new Set(values)].filter((value) => value !== null).map((value, index) => [value, index + 1]));
    return values.map((value) => (value === null ? null : places.get(value)!));
  };
  const [branches, observations] = [numbered(counterfactuals.map(({ branch }) => branch.id)), numbered(counterfactuals.map(({ fingerprint }) => fingerprint))];
  const rehearsal = ({ failedChecks, error, ...rest }: RehearsalResult) => ({ ...rest, failedChecks: failedChecks.map(({ id }) => id), gaveAnAnswer: error === null });
  const { unrepaired } = body;
  const replays = counterfactuals.map((each, index) => ({ ...each, branch: branches[index], observation: observations[index], rehearsal: each.rehearsal && { ...each.rehearsal, failedChecks: each.rehearsal.failedChecks?.map(({ id }) => id) ?? null } }));

  // What is worked out for the publication stands here. Whatever else a report has under these names, `PUBLICATION` takes or leaves.
  const reading = new Reading(wordsReadOf(body.incident.id));
  const publication = PUBLICATION(
    {
      ...body,
      schema: "rewind.public-diagnosis/1",
      notice: NOTICE,
      source: { runId: run.id, startedAt: run.startedAt, durationMs: run.durationMs, digest: source },
      smokeTest: run.live?.memoryProof.runId,
      captured: captured === null ? null : { ...captured, continuity: captured.continuity ?? [] },
      freshStart: body.reset,
      // Up to version 6 only that they were sound got out. The published copies of those reports stay as they are.
      unrepaired: unrepaired === null ? null : strict ? { sound: unrepaired.sound, witness: rehearsal(unrepaired.witness), ordinary: rehearsal(unrepaired.ordinary), cleanRoom: rehearsal(unrepaired.cleanRoom) } : { sound: unrepaired.sound },
      interventions: body.interventions.map((each) => ({ ...each, witness: rehearsal(each.witness), recorded: rehearsal(each.recorded), ordinary: rehearsal(each.ordinary), cleanRoom: rehearsal(each.cleanRoom) })),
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
      replays: strict ? replays : counterfactuals.map((each) => ({ ...each, branch: undefined, rehearsal: undefined })),
    },
    "",
    reading,
  );

  const text = JSON.stringify(publication);
  for (const [what, form] of NOT_PUBLIC) if (form.test(text)) return refuse(`it would hold ${what}`);
  // The forms by which this program knows a secret, or data about somebody, wherever else it looks for them.
  const more = secretsIn(text)[0] ?? personalIn(text);
  if (more !== null) return refuse(`it would hold ${more}`);
  if (privateValues(report).some((value) => text.includes(value))) return refuse("it would hold the name of a machine, a process or a cluster of this run");
  return { publication, unknown: reading.unknown };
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
 * Lets a publication out by itself only when every word in it is known to be synthetic, which its digests do not show: a
 * report that was changed and sealed anew has digests that fit, too. Anything else somebody has to have read: `reviewed` is the digest of the very text they read, so it speaks for no other. A review does not get past
 * `publicationOf`, which refuses what looks private in any case.
 */
export function release(report: DiagnosisReport, reviewed?: string): Release {
  const { publication, unknown } = read(report);
  const text = `${JSON.stringify(publication, null, 2)}\n`;
  const digest = sha256(text);
  if (reviewed !== undefined && reviewed !== digest) throw new UsageError(`nothing was published: --reviewed names another text than this one, whose digest is ${digest}`);
  const about = unreviewedIn(report);
  // Of an incident of somebody's own, every word is unread, and saying so once is enough.
  const unreviewed = wordsReadOf(report.body.incident.id) === null ? about : [...about, ...unknown];
  return { text, digest, unreviewed, released: unreviewed.length === 0 || reviewed === digest };
}

function privateValues({ run, evidence }: DiagnosisReport): string[] {
  const named = evidence.counterfactuals.flatMap(({ branch, instance, cleanup }) => [branch.id, branch.disk, instance, ...cleanup.removed]);
  const live = run.live === undefined ? [] : [run.live.apiSha256, run.live.build, run.live.memoryProof.digest];
  const continuity = Object.values(evidence.sourceContinuity ?? {}).map((value) => (typeof value === "string" ? value : null));
  // A short one, such as the number of a transaction, stands in any text by chance. None of the fields written above holds one.
  return [...named, evidence.sourceInstance, ...evidence.cleanup.removed, ...live, ...continuity].filter((value): value is string => value !== null && value.length >= 8);
}
