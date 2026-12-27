import type { DiagnosisReport } from "../causal/report.ts";
import { canonicalJson, digestOf, sha256 } from "../core/canonical.ts";
import { incidentIds, incidentOf } from "../incidents/index.ts";
import { patched, readTrace, tracePath, type Incident } from "../incidents/incident.ts";
import type { Trace } from "../causal/trace.ts";
import type { Vocabulary } from "./reading.ts";
import { vocabularyOf } from "./words.ts";

/** The host of the applications made of suspended functions. It says nothing of its own about any of them. */
const TASKS: readonly string[] = [
  // As it ran on the cluster in December 2026.
  "947aad2890bc4770aa216641ce54e21dde2f626b51f96f5b06fa4ab5732c8f20",
  // It takes a job from nobody but whoever started it. What it reports is the same.
  "b7aeaa053336f876ec3a1ba59e1beed143d12b5e706bd285cd71c4d9385df474",
];

/**
 * The five incidents of this repository, whose every word was made up and read before it was written here. `words` is a digest
 * of all that a report can take from one of them: the application, the trace, and what is said of the repairs. `guests` are
 * the digests of what runs beside the application. For `orders` and `holds` that is the shop's own data and the text of its answers too.
 *
 * They are written down and not worked out, so that somebody who puts real data into a fixture does not make it known by
 * that. Whoever changes a fixture reads it again, and then changes its digest here. A test says which one is due.
 */
const REVIEWED: Readonly<Record<string, { readonly words: string; readonly guests: readonly string[] }>> = {
  checkout: { words: "6f9fe79754d15a8691d2e4836a18e506a67117ba705bd57c5a40f288f764b04b", guests: TASKS },
  inventory: { words: "2387e9bed356528b0bbc866676ae00aefa487352c218a90a2b1c1b0aede4afff", guests: TASKS },
  payouts: { words: "c88df18b9b0620d069c48b5e7fb602082ae0a06f0965638b1a0d496520bece50", guests: TASKS },
  orders: {
    words: "6efa396e50ed83345d289e1a6d8f3a168cbe2f9dfd36d752dbf3a456b3b08e9e",
    guests: [
      // As it ran on the cluster on 26 December 2026, when the application and the agent were one user.
      "23cf0759b218d6d225b72ef0ece5fe631f6dd2cf8b41ba05be828733f8f382dc",
      // With a user for each. The application, its data and its answers are the same.
      "8b5f0199d93ce43c2c52e136542347192418465d729655d79a4637332cd788a4",
      // With an agent that knows which request waits in which session. What it says of the shop is the same.
      "3ce09451f0c40830b74093b2b572c0c68c90171b3be6a2277e0754857caff0a9",
      // With an agent that is asked which of its variables nobody gave it, and names them without a value. What it says of the shop is the same.
      "5da1f1ee4092f4682307e544a776873568954cc224ee7baad266c120723df5ab",
    ],
  },
  holds: { words: "026aaaaa0b3faae37f8f633fb83e444781497d90f099f281f2c49c380b2bcbdb", guests: ["83168b44fdfa1256655f1b8d5c604391e507d780934f452ddd12e3bd2274e318"] },
};

const about = ({ id, title, hypothesis, provenance }: { id: string; title: string; hypothesis: string; provenance: string }) => ({ id, title, hypothesis, provenance });

export const wordsOf = ({ id, title, app, interventions }: Incident, trace: Trace): string => digestOf({ id, title, app: sha256(app), trace, interventions: interventions.map((each) => ({ ...about(each), edits: each.edits })) });

/** Whether an incident of this repository still is, word for word, what was read. */
export const isReviewed = (id: string): boolean => Object.hasOwn(REVIEWED, id) && incidentIds.includes(id) && wordsOf(incidentOf(id), readTrace(tracePath(id))) === REVIEWED[id]!.words;

/** Whether what runs beside the application, with this digest, was read too. */
export const isReviewedGuest = (id: string, guestSha256: string): boolean => Object.hasOwn(REVIEWED, id) && REVIEWED[id]!.guests.includes(guestSha256);

/** Every word that a report about this incident can hold and that was read. Null for an incident that is not one of ours, or not any more. */
export const wordsReadOf = (id: string): Vocabulary | null => (isReviewed(id) ? vocabularyOf(incidentOf(id), readTrace(tracePath(id))) : null);

/**
 * Where a report has words that nobody is known to have read: an application, a trace, a repair or an error of somebody's own.
 * They can hold a customer's name, an address or a secret in a form that no filter knows. None means that all of its words
 * come from the five incidents of this repository.
 *
 * This compares what a report is about as a whole. Each single text in what would be published is held against
 * `wordsReadOf` as well, by `release`, which alone decides.
 */
export function unreviewedIn({ body, evidence }: DiagnosisReport): string[] {
  const { incident, trace } = body;
  const words = wordsReadOf(incident.id);
  if (words === null) return ["the incident is none of this repository's, or was changed here"];
  const ours = incidentOf(incident.id);
  const recording = readTrace(tracePath(ours.id));
  const found: string[] = [];
  const same = (what: string, holds: boolean) => {
    if (!holds) found.push(what);
  };
  same("nobody declared its data to be synthetic", incident.synthetic === true && trace.synthetic !== false);
  same("the application is another one than this repository's", incident.title === ours.title && incident.appSha256 === sha256(ours.app));
  same("what runs beside the application, with its data, is another version than those that were read", isReviewedGuest(ours.id, incident.guestSha256));
  const known = new Set(recording.events.map((event) => canonicalJson(event)));
  same("the trace is not a part of this repository's", canonicalJson({ ...trace, events: [] }) === canonicalJson({ ...recording, events: [] }) && trace.events.every((event) => known.has(canonicalJson(event))));
  const repairs = new Set(ours.interventions.map((each) => canonicalJson({ ...about(each), patchedSha256: sha256(patched(ours.app, each)) })));
  same("a repair is not one of this repository's", body.interventions.every((each) => repairs.has(canonicalJson({ ...about(each), patchedSha256: each.patchedSha256 }))));
  same("where it ran has a name that is not one of RewindLens's own", words.provider(body.provider.label));
  same("it names a problem in words that are not RewindLens's own", body.problems.every(words.problem) && (body.search?.problem ?? null) === null);
  const reset = body.reset === null ? [] : [body.reset.strict, body.reset.lenient, body.reset.recorded];
  same("a replay ended in an error, and its reason is in there", [...evidence.counterfactuals, ...reset].every(({ verdict, reason }) => verdict !== "inconclusive" || reason === null));
  return found;
}
