import { adapterOf, type Adapter } from "../causal/adapter.ts";
import type { Trace } from "../causal/trace.ts";
import { digestOf, sha256 } from "../core/canonical.ts";
import { personalIn } from "../core/personal.ts";
import { UsageError } from "../core/usage-error.ts";
import { isReviewed, isReviewedGuest } from "../evidence/known.ts";
import { readTrace, tracePath, type Incident } from "../incidents/incident.ts";
import { incidentIds, incidentOf } from "../incidents/index.ts";
import { assertMayBeCaptured, type Contents, type Inventory } from "../live/capture-policy.ts";
import { contentsOf } from "../live/contents.ts";
import { imageKindOf } from "../live/images.ts";

/** One of the incidents of this repository, as it was read: all that a tenant can have run. */
export interface Fixture {
  readonly id: string;
  readonly incident: Incident;
  readonly trace: Trace;
  readonly adapter: Adapter;
  readonly contents: Contents;
  /** Of everything of it that goes into a machine. */
  readonly sha256: string;
}

const refuse = (why: string): never => {
  throw new UsageError(`not where tenants share a cluster: ${why}. Nothing was sent`);
};

const partsOf = ({ parts }: Contents) => parts.map(({ what, text }) => ({ what, sha256: sha256(text) }));

/** By its name alone. Nothing of what a tenant gives goes into a machine, and a fixture that was changed since it was read is none. */
export function approvedFixture(id: string): Fixture {
  if (!incidentIds.includes(id)) return refuse(`only the incidents of this repository are run there, which are ${incidentIds.join(", ")}`);
  const incident = incidentOf(id);
  const trace = readTrace(tracePath(id));
  const adapter = adapterOf(incident);
  if (!isReviewed(id) || !isReviewedGuest(id, adapter.sha256)) return refuse(`${id} is not word for word what was read here`);
  const contents = contentsOf(incident, trace);
  return { id, incident, trace, adapter, contents, sha256: digestOf(partsOf(contents)) };
}

/**
 * What may be in a machine beside those of others. A single operator may give a word for an image or for data. Here nobody can: the
 * image is one of those that are known by their digest, and every part is, to the byte, one of a fixture that was read. That
 * something is declared to be made up counts for nothing. So there is no real data in a snapshot that this could leave behind.
 */
export function assertMayBeShared(contents: Contents, image: string, key?: string): Inventory {
  if (contents.own !== null) return refuse(`nobody has declared that the data of ${contents.own} is made up, and no word is taken for it`);
  let known = false;
  try {
    known = imageKindOf(image, false) === "test";
  } catch {
    // Why it is none of them does not matter here, and it could repeat what was given.
  }
  if (!known) return refuse("the image is none of those that are known here by their digest");
  const read = new Set(incidentIds.filter((id) => isReviewed(id)).flatMap((id) => partsOf(approvedFixture(id).contents)).map((part) => part.sha256));
  for (const { what, text } of contents.parts) {
    if (!read.has(sha256(text))) return refuse(`${what} is not, to the byte, a part of an incident that was read here`);
    const personal = personalIn(text);
    if (personal !== null) return refuse(`${what} holds what looks like ${personal}`);
  }
  return assertMayBeCaptured(contents, { ownAllowed: false, key });
}
