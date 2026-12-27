import { digestOf } from "../core/canonical.ts";
import { asLines } from "../core/visible.ts";
import type { ProviderInfo } from "../providers/provider.ts";
import type { StorageSummary } from "../providers/virtax/storage-summary.ts";
import type { Provenance } from "./candidate.ts";
import type { ScenarioResult, Verdict } from "./verdict.ts";

export interface CandidateReport {
  readonly id: string;
  readonly title: string;
  readonly hypothesis: string;
  readonly provenance: Provenance;
  /** `before` is null for a file the baseline does not have, or when there was no baseline to compare with. */
  readonly patch: readonly { readonly path: string; readonly before: string | null; readonly after: string }[];
  readonly verdict: Verdict;
  readonly reasons: readonly string[];
  readonly scenarios: readonly ScenarioResult[];
  /** The branch's workspace before the patch and after the last scenario. */
  readonly evidence: { readonly before: string; readonly after: string; readonly changed: readonly string[] } | null;
}

/**
 * Everything here follows from the inputs alone: no times, no ids, no nonces, no parallelism. The same tree gives the
 * same body, and so the same digest.
 */
export interface ReportBody {
  readonly schema: "forklab.report/1";
  readonly provider: ProviderInfo;
  readonly subject: { readonly id: string; readonly synthetic: boolean; readonly sha256: string };
  readonly oracle: { readonly id: string; readonly sha256: string };
  readonly baseline: {
    readonly fingerprint: string;
    readonly files: number;
    readonly sourceUnchanged: boolean;
    readonly lateForkMatches: boolean;
  } | null;
  readonly control: { readonly reproduced: boolean; readonly scenarios: readonly ScenarioResult[] } | null;
  readonly candidates: readonly CandidateReport[];
  readonly outcome: "conclusive" | "inconclusive";
  readonly problems: readonly string[];
  readonly accepted: string[];
  readonly cleanedUp: boolean;
}

/** What differs from one run to the next, kept apart from the body and out of its digest. */
export interface RunInfo {
  readonly id: string;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly maxParallel: number;
  readonly node: string;
  readonly platform: string;
  /** What the machines were made from, where that is known: the reference asked for, and the digest it stood for. */
  readonly image?: { readonly reference: string; readonly digest: string | null };
  /** What a run on a cluster was told of its disks, in no digest and with null for what nobody said. Earlier reports do not have it. */
  readonly storage?: StorageSummary;
  /** On a live cluster only. */
  readonly live?: {
    /** What the cluster said it runs. */
    readonly build: string;
    readonly apiSha256: string;
    /** How the key got there. Earlier reports do not say. */
    readonly transport?: "tls" | "loopback" | "private";
    /** Whose data was put on the cluster: declared to be made up, or somebody's own. Earlier reports do not say. */
    readonly data?: "declared-synthetic" | "own";
    /** Whether the image is one that is known here by its digest, or somebody gave their word for it. */
    readonly image?: "test" | "own";
    /** What each machine had, and how many there were at most. Earlier reports do not say, and had 1 processor and 1 GiB. */
    readonly machines?: { readonly cpus: number; readonly memoryBytes: number; readonly atOnce: number };
    /** The separate smoke test that showed RAM carried into forks here. This experiment does not show it itself. */
    readonly memoryProof: {
      readonly runId: string;
      readonly digest: string;
      readonly finishedAt: string;
      /** The key that signed it, by its digest. Not there where nothing signs it: then nobody can say who made that evidence. */
      readonly signedBy?: string;
    };
  };
}

export interface Report {
  readonly run: RunInfo;
  /** SHA-256 of the canonical JSON of `body`. Finds a changed report; it is no signature, since anyone can recompute it. */
  readonly digest: string;
  readonly body: ReportBody;
}

/** Who vouches for a smoke test, for people. Evidence that nothing signs was checked, and could have been made by anybody. */
export const signerOf = ({ signedBy }: NonNullable<RunInfo["live"]>["memoryProof"]): string => (signedBy === undefined ? ", which nothing signs" : `, signed with the key ${signedBy.slice(0, 16)}`);

export function digestOfBody(body: ReportBody): string {
  return digestOf(body);
}

export function seal(body: ReportBody, run: RunInfo): Report {
  return { run, digest: digestOfBody(body), body };
}

export function formatReport({ run, body, digest }: Report): string {
  const width = Math.max(...body.candidates.map((candidate) => candidate.id.length), "control".length);
  const line = (id: string, scenarios: readonly ScenarioResult[], verdict: string) => {
    const count = (kind: ScenarioResult["kind"]) => {
      const ran = scenarios.filter((scenario) => scenario.kind === kind);
      return `${ran.filter((scenario) => scenario.outcome === "pass").length}/${ran.length}`;
    };
    return `  ${id.padEnd(width)}  defect ${count("defect")}  regression ${count("regression")}  ${verdict}`;
  };
  const out = [
    `Provider   ${body.provider.label}`,
    run.live === undefined
      ? "Memory     not captured, files only"
      : `Memory     shown by smoke test ${run.live.memoryProof.runId}${signerOf(run.live.memoryProof)}, not by this run, whose state is in files`,
    `Subject    ${body.subject.id}${body.subject.synthetic ? " (synthetic fixture)" : ""}`,
    `Baseline   ${body.baseline?.fingerprint.slice(0, 16) ?? "none"}`,
    "",
    "Scenarios passed, by branch",
  ];
  if (body.control) out.push(line("control", body.control.scenarios, body.control.reproduced ? "incident reproduced" : "INCIDENT NOT REPRODUCED"));
  for (const candidate of body.candidates) {
    out.push(line(candidate.id, candidate.scenarios, `${candidate.verdict.toUpperCase()} [${candidate.provenance.kind}]`));
    for (const reason of candidate.reasons) out.push(`  ${" ".repeat(width)}  - ${reason}`);
  }
  out.push("", `Outcome    ${body.outcome}; accepted: ${body.accepted.join(", ") || "none"}`);
  for (const problem of body.problems) out.push(`Problem    ${problem}`);
  out.push(`Digest     ${digest}`);
  return asLines(out);
}
