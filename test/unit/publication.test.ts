// What `publish` lets out of a diagnosis, and what makes it let out nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnose } from "../../src/causal/diagnosis.ts";
import { sealDiagnosis, type DiagnosisReport } from "../../src/causal/report.ts";
import type { Trace } from "../../src/causal/trace.ts";
import { adapterOf } from "../../src/causal/adapter.ts";
import { isReviewed, isReviewedGuest, unreviewedIn, wordsOf } from "../../src/evidence/known.ts";
import { NOT_PUBLIC } from "../../src/evidence/not-public.ts";
import { publicationOf, release } from "../../src/evidence/publication.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentIds, incidentOf } from "../../src/incidents/index.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";
import { tallyAdapter, tallyIncident, tallyTrace } from "../support/tally/tally.ts";

const { body, evidence } = await diagnose({ lab: new MockLab(tallyAdapter), incident: tallyIncident, trace: tallyTrace, emit: () => {}, concurrency: 4, maxRuns: 100, maxMs: 60_000, execTimeoutMs: 10_000, exact: false });
const info = { id: "run-1", startedAt: "2026-01-01T00:00:00.000Z", durationMs: 1, maxParallel: 4, node: "v22", platform: "test" };
/** Sealed anew, as if the run had come out like that. */
const sealed = (changes: { body?: object; evidence?: object } = {}): DiagnosisReport => sealDiagnosis(info, { ...body, ...changes.body }, { ...evidence, ...changes.evidence });

test("the finding and the counts get out, and nothing that names a process or a branch", () => {
  const report = sealed();
  const publication = publicationOf(report);
  assert.equal(publication.source.digest, report.digest);
  assert.deepEqual(publication.search!.witness, ["t2", "t4", "t5"]);
  assert.equal(publication.replays.length, evidence.counterfactuals.length);
  assert.deepEqual([publication.provider.live, publication.forks, publication.branches.inTheSourcesProcess], [false, "rebuilt", 0]);
  const text = JSON.stringify(publication);
  const names = evidence.counterfactuals.flatMap(({ branch, instance }) => [branch.id, instance]).filter((name) => name !== null);
  assert.ok(names.length > 20 && evidence.sourceInstance!.length > 20);
  for (const name of [...names, evidence.sourceInstance!, ...Object.values(evidence.sourceContinuity!).map(String)]) assert.ok(!text.includes(name), name);
});

test("a field that nobody named here does not get out", () => {
  assert.doesNotMatch(JSON.stringify(publicationOf(sealed({ body: { secret: "canary-value" }, evidence: { note: "canary-value" } }))), /canary/);
});

for (const [what, changes, why] of [
  ["a report that something was changed in", null, /does not match its digests/],
  ["a run that left something behind", { evidence: { cleanup: { removed: [], left: [{ id: "x", why: "held" }] } } }, /left something behind/],
  ["an address in a problem", { body: { problems: ["no answer from 10.20.30.40"] } }, /an IPv4 address/],
  ["a path in one", { body: { problems: ["cannot read /Users/somebody/key"] } }, /a path on somebody's computer/],
  ["a token in one", { body: { problems: ["Bearer abcdefghijkl"] } }, /looks like a token/],
  ["the id of the source in one", { body: { problems: [`lost ${evidence.sourceInstance!.slice(0, 36)}`] } }, /a UUID|name of a machine/],
  ["a value of its continuity in one", { body: { problems: [`began ${evidence.sourceContinuity!["born"]}`] } }, /name of a machine, a process or a cluster/],
] satisfies [string, object | null, RegExp][]) {
  test(`nothing is published of ${what}`, () => {
    const report = changes === null ? { ...sealed(), body: { ...body, claim: "global-minimum" as const } } : sealed(changes);
    assert.throws(() => publicationOf(report), (error: Error) => error.message.startsWith("nothing was published: ") && why.test(error.message));
  });
}

// Everything above is what could be published. From here on: whether it is.
const checkout = incidentOf("checkout");
const recording = readTrace(tracePath("checkout"));
const diagnosed = async (trace: Trace) => await diagnose({ lab: new MockLab(), incident: checkout, trace, emit: () => {}, concurrency: 4, maxRuns: 100, maxMs: 60_000, execTimeoutMs: 10_000, exact: false });
const ours = await diagnosed(recording);
const oursSealed = (changes: { body?: object; evidence?: object; info?: object } = {}) => sealDiagnosis({ ...info, ...changes.info }, { ...ours.body, ...changes.body }, { ...ours.evidence, ...changes.evidence });

test("each incident of this repository is, word for word, what was read before it was called synthetic", () => {
  for (const id of incidentIds) {
    const incident = incidentOf(id);
    const due = `${id} was changed. Read all of it, that no line is anybody's real data, and then write this into src/evidence/known.ts: `;
    assert.ok(isReviewed(id), `${due}words ${wordsOf(incident, readTrace(tracePath(id)))}`);
    assert.ok(isReviewedGuest(id, adapterOf(incident).sha256), `${due}guest ${adapterOf(incident).sha256}`);
  }
  assert.equal(isReviewed("toString"), false);
});

test("a report in this repository's own words is published without a question", () => {
  const { released, unreviewed, text, digest } = release(oursSealed());
  assert.deepEqual([released, unreviewed], [true, []]);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(JSON.parse(text).incident.id, "checkout");
  // Also with a part of the trace, and when all it says is that its budget is used up.
  assert.equal(release(oursSealed({ body: { trace: { ...recording, events: recording.events.slice(0, 5) }, problems: ["the search ended early: the budget of 4 replays is used up"] } })).released, true);
});

/** A name that no filter could know for one. */
const NAME = "Jane Example of 12 Harbour Street";
const withName = { ...recording, events: recording.events.map((event, index) => (index === 0 ? { ...event, args: { ...event.args, note: NAME } } : event)) };
const [firstRepair, ...repairs] = ours.body.interventions;
const [firstReplay, ...replays] = ours.evidence.counterfactuals;
for (const [what, changes, why] of [
  ["a customer's name in an event", { body: { trace: withName } }, /the trace is not a part/],
  ["a title of somebody's own", { body: { trace: { ...recording, title: NAME } } }, /the trace is not a part/],
  ["another failure", { body: { trace: { ...recording, failure: { ...recording.failure, subject: NAME } } } }, /the trace is not a part/],
  ["an application of somebody's own", { body: { incident: { ...ours.body.incident, appSha256: "0".repeat(64) } } }, /the application is another one/],
  ["other data beside the application", { body: { incident: { ...ours.body.incident, guestSha256: "0".repeat(64) } } }, /with its data, is another version/],
  ["an incident nobody here knows", { body: { incident: { ...ours.body.incident, id: "acme-billing" } } }, /none of this repository's/],
  ["a repair of somebody's own", { body: { interventions: [{ ...firstRepair, hypothesis: NAME }, ...repairs] } }, /a repair is not one/],
  ["an error of a cluster", { body: { problems: [`no answer from the machine of ${NAME}`] } }, /a problem in words that are not/],
  ["an error in a replay", { evidence: { counterfactuals: [{ ...firstReplay, verdict: "inconclusive", reason: `the application threw: no such customer ${NAME}` }, ...replays] } }, /ended in an error/],
] satisfies [string, object, RegExp][]) {
  test(`with ${what} it is not published before somebody has read that very text`, () => {
    const report = oursSealed(changes);
    const draft = release(report);
    assert.equal(draft.released, false);
    assert.match(draft.unreviewed.join("\n"), why);
    assert.throws(() => release(report, "0".repeat(64)), /--reviewed names another text than this one/);
    assert.deepEqual(release(report, draft.digest), { ...draft, released: true });
    // What was read of one report says nothing about another.
    assert.throws(() => release(oursSealed({ body: { problems: ["something else"] } }), draft.digest), /names another text/);
  });
}

test("a review does not get a private value out", () => {
  assert.throws(() => release(oursSealed({ body: { problems: ["mail to jane@example.com"] } }), "0".repeat(64)), /an email address/);
});

test("a second application's report is not taken for one of ours", () => {
  assert.deepEqual(unreviewedIn(sealed()), ["the incident is none of this repository's, or was changed here"]);
});

test("a run whose id would lead to another file is refused", () => {
  for (const id of ["../../../.zshrc", "a/b", "", ".", "a\u0000b", undefined]) assert.throws(() => release(oursSealed({ info: { id } })), /no usable id/, String(id));
});

test("forms of secrets that were let through before, and words that only look like them", () => {
  const found = (text: string) => NOT_PUBLIC.filter(([, form]) => form.test(text)).map(([what]) => what);
  // Made up here, and put together so that no scanner takes this file for a leak.
  for (const text of ["AKIA" + "ABCDEFGHIJKLMNOP", "ghs_" + "a".repeat(36), "glpat-" + "a".repeat(20), "npm_" + "a".repeat(36), "AIza" + "a".repeat(35), "xoxe-" + "1".repeat(20)]) assert.deepEqual(found(`key ${text}.`), ["something that looks like a token"], text);
  assert.deepEqual(found("postgres://shop:" + "hunter2@db/shop"), ["an address with a password in it"]);
  for (const text of ["2001:db8::1", "at fe80::1:2 now", "2001:db8:0:0:0:0:0:1"]) assert.deepEqual(found(text), ["an IPv6 address"], text);
  for (const text of ["sum(r.quantity)::int", "a::dec", "std::cafe", "order:O-101:stock-read", "12:30:45", "https://github.com/a/b", "AKIAbcdefghijklmnopqr"]) assert.deepEqual(found(text), [], text);
});
