import { digestOf } from "../core/canonical.ts";
import { UsageError } from "../core/usage-error.ts";
import { NOT_PINNED, pinnedIn } from "../providers/virtax/proven-image.ts";
import { sdkVersion } from "./connection.ts";
import { CODE_SHA256, isSmoke, outcomeOf, type SmokeEvidence } from "./smoke.ts";

/** A cluster can be changed or installed anew under the same address, so a proof does not last. */
export const PROOF_LASTS_MS = 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/** A smoke test that passed on this cluster. The only thing that lets a run say its points hold memory. */
export interface MemoryProof {
  readonly runId: string;
  readonly digest: string;
  readonly finishedAt: string;
  readonly build: string;
}

export interface ProofFor {
  readonly apiSha256: string;
  readonly image: string;
  readonly now: Date;
}

/**
 * Decides whether a smoke test's evidence vouches for the run about to start. Works the outcome out again from the
 * checks, and does not take the file's word for it. That verifies the file, and does not say who made it: one that was made to
 * deceive can still pass, since nothing signs it. For that there is `acceptAttested`.
 */
export function acceptProof(evidence: unknown, wanted: ProofFor): MemoryProof {
  const refuse = (why: string): never => {
    throw new UsageError(`the smoke test's evidence does not vouch for this run: ${why}.\nRun it again: node src/cli.ts smoke --live`);
  };
  const { body, digest } = (evidence ?? {}) as Partial<SmokeEvidence>;
  if (!isSmoke(body?.schema)) return refuse("it is no evidence of a smoke test");
  if (digestOf(body) !== digest) return refuse("it was changed after it was written");
  // Of what the older kind shows, nothing was taken back. It does not say whether machines reach each other.
  if (body.schema !== "forklab.smoke/2") return refuse("it was made by an earlier smoke test, which did not try whether machines reach each other");
  if (!body.cluster.live) return refuse("it was not made on a live cluster");
  if (outcomeOf(body) === "inconclusive") return refuse("it could not tell whether a machine read its disk or its memory, and so says nothing of the disks");
  if (body.outcome !== "passed" || outcomeOf(body) !== "passed") return refuse("the smoke test did not pass");
  if (body.client.apiSha256 !== wanted.apiSha256) return refuse("it was made through another VIRTAX_API");
  if (body.image !== wanted.image) return refuse(`it was made with the image ${body.image}`);
  if (body.imageDigest === null && pinnedIn(body.image) === null) return refuse(`the cluster did not say what ${body.image} stood for, and ${NOT_PINNED}`);
  if (body.client.sdk !== sdkVersion) return refuse(`it was made with version ${body.client.sdk} of the SDK`);
  if (body.client.codeSha256 !== CODE_SHA256) return refuse("the code that captures and forks has changed since");
  const age = wanted.now.getTime() - Date.parse(body.run.finishedAt);
  if (!(age <= PROOF_LASTS_MS)) return refuse("it is more than 24 hours old");
  if (age < -CLOCK_SKEW_MS) return refuse("it is dated in the future");
  return { runId: body.run.id, digest, finishedAt: body.run.finishedAt, build: body.cluster.build };
}

/** What the image of an accepted smoke test stood for, or null where the cluster did not say. Every machine of the run is held to it. */
export const provenDigest = (accepted: unknown): string | null => (accepted as SmokeEvidence).body.imageDigest;

/** The last thing to compare, once the cluster has said what it runs. */
export function sameBuild(proof: MemoryProof, build: string): void {
  if (proof.build !== build) {
    throw new UsageError(`the smoke test passed on build ${proof.build}, and the cluster now runs ${build}.\nRun it again: node src/cli.ts smoke --live`);
  }
}
