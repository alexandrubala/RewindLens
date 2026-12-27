import { randomUUID, type KeyObject } from "node:crypto";
import { digestOf } from "../core/canonical.ts";
import { assertSigned, signed, type Signed } from "../core/signing.ts";
import { UsageError } from "../core/usage-error.ts";
import { acceptProof, PROOF_LASTS_MS, type MemoryProof, type ProofFor } from "./proof.ts";
import type { SmokeEvidence } from "./smoke.ts";

export const ATTESTED = "forklab.attested-proof/1";
/** Whom a proof is for, where nobody shares a cluster. */
export const OPERATOR = "operator";
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * What somebody with a key says of one smoke test. Its evidence holds all of this too, but whoever can write a file can write
 * that. Here it is signed, together with whom it is for and until when, so that it is good for nothing else.
 */
export interface Attestation {
  readonly schema: typeof ATTESTED;
  readonly runId: string;
  /** Of the evidence, which says all that was checked. */
  readonly digest: string;
  readonly apiSha256: string;
  readonly build: string;
  readonly image: string;
  readonly imageDigest: string | null;
  readonly codeSha256: string;
  readonly sdk: string;
  readonly finishedAt: string;
  readonly audience: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly nonce: string;
  /** Good for one run. Else for as many as are begun before it expires. */
  readonly once: boolean;
}
export interface AttestedProof {
  readonly evidence: SmokeEvidence;
  readonly attestation: Signed<Attestation>;
}

const saidBy = ({ body, digest }: SmokeEvidence) => ({
  runId: body.run.id, digest, apiSha256: body.client.apiSha256, build: body.cluster.build, image: body.image, imageDigest: body.imageDigest, codeSha256: body.client.codeSha256, sdk: body.client.sdk, finishedAt: body.run.finishedAt,
});

/** Signs nothing that would not vouch for a run today: no simulated test, no failed one, none of other code. */
export function attest(evidence: unknown, { key, audience = OPERATOR, once = false, now = new Date() }: { readonly key: KeyObject; readonly audience?: string; readonly once?: boolean; readonly now?: Date }): AttestedProof {
  const { body, digest } = (evidence ?? {}) as Partial<SmokeEvidence>;
  acceptProof(evidence, { apiSha256: body?.client?.apiSha256 ?? "", image: body?.image ?? "", now });
  const whole = { body: body!, digest: digest! };
  const expires = Math.min(Date.parse(whole.body.run.finishedAt) + PROOF_LASTS_MS, now.getTime() + PROOF_LASTS_MS);
  const statement: Attestation = { schema: ATTESTED, ...saidBy(whole), audience, issuedAt: now.toISOString(), expiresAt: new Date(expires).toISOString(), nonce: randomUUID(), once };
  return { evidence: whole, attestation: signed(ATTESTED, statement, key) };
}

/** Whether a file claims to be signed. It says nothing of whether it is. */
export const looksAttested = (given: unknown): given is AttestedProof => typeof given === "object" && given !== null && "attestation" in given;

export interface AttestedFor extends ProofFor {
  /** The one key that is believed. It comes from whoever runs this, and never from the proof. */
  readonly trusted: KeyObject;
  readonly audience: string;
}

export interface SignedProof extends MemoryProof {
  /** The digest of the public key. */
  readonly signedBy: string;
  readonly once: { readonly nonce: string; readonly expires: number } | null;
}

/**
 * The signature first, and then all that an unsigned proof has to stand up to. That one shows that a file was not damaged. This
 * shows who made it: whoever has the key. It does not show that they are right, or that their computer was not somebody else's.
 */
export function acceptAttested(given: unknown, { trusted, audience, ...wanted }: AttestedFor): SignedProof {
  const refuse = (why: string): never => {
    throw new UsageError(`this signed proof does not vouch for this run: ${why}`);
  };
  if (!looksAttested(given)) return refuse("nothing signs it");
  const { evidence, attestation } = given;
  let said: Attestation;
  try {
    said = assertSigned<Attestation>(ATTESTED, attestation, trusted);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  if (said.schema !== ATTESTED) return refuse("it is a statement of another kind");
  if (typeof evidence?.body !== "object" || evidence.body === null || digestOf(evidence.body) !== said.digest) return refuse("its evidence is not the one that was signed");
  for (const [what, is] of Object.entries(saidBy(evidence))) if (said[what as keyof Attestation] !== is) return refuse(`what was signed and its evidence differ in ${what}`);
  if (said.audience !== audience) return refuse("it is for somebody else");
  const [issued, expires, at] = [Date.parse(said.issuedAt), Date.parse(said.expiresAt), wanted.now.getTime()];
  if (!(at < expires) || !(expires - issued <= PROOF_LASTS_MS)) return refuse("it has expired");
  if (!(issued <= at + CLOCK_SKEW_MS)) return refuse("it is dated in the future");
  if (typeof said.nonce !== "string" || said.nonce.length < 32 || typeof said.once !== "boolean") return refuse("it does not say how often it may be used");
  return { ...acceptProof(evidence, wanted), signedBy: attestation.keyId, once: said.once ? { nonce: said.nonce, expires } : null };
}
