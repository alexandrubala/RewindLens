// What `publish` lets out of a diagnosis, and what makes it let out nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, diagnose } from "../../src/causal/diagnosis.ts";
import { sealDiagnosis, type DiagnosisReport } from "../../src/causal/report.ts";
import type { Trace } from "../../src/causal/trace.ts";
import { adapterOf } from "../../src/causal/adapter.ts";
import { isReviewed, isReviewedGuest, unreviewedIn, wordsOf, wordsReadOf } from "../../src/evidence/known.ts";
import { NOT_PUBLIC } from "../../src/evidence/not-public.ts";
import { publicationOf, release } from "../../src/evidence/publication.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentIds, incidentOf } from "../../src/incidents/index.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";
import { createService } from "../support/simulated-applications.ts";
import { tallyAdapter, tallyIncident, tallyTrace } from "../support/tally/tally.ts";

const { body, evidence } = await diagnose({ lab: new MockLab(tallyAdapter), incident: tallyIncident, trace: tallyTrace, emit: () => {}, concurrency: 4, maxRuns: 100, maxMs: 60_000, execTimeoutMs: 10_000, exact: false });
const info = { id: "20260101T000000Z-00000001", startedAt: "2026-01-01T00:00:00.000Z", durationMs: 1, maxParallel: 4, node: "v22", platform: "test" };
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
  ["a token of the service in one", { body: { problems: [`rwl_${"0a".repeat(8)}_${"x".repeat(43)}`] } }, /a token of this program's service/],
  ["a login in one", { body: { problems: ["machine shop.test login a password b"] } }, /a login of a \.netrc file/],
  ["somebody's number in one", { body: { problems: ["it was for 2900101410011"] } }, /somebody's personal number/],
  ["a card in one", { body: { problems: ["paid with 4539 1488 0343 6467"] } }, /the number of a payment card/],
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

test("what the applications say while they are replayed is all known, so that an ordinary report needs no reader", async () => {
  for (const id of ["checkout", "inventory", "payouts"]) {
    const incident = incidentOf(id);
    const trace = readTrace(tracePath(id));
    const words = wordsReadOf(id)!;
    const said = { note: new Set<string>(), task: new Set<string>(), refusal: new Set<string>(), reason: new Set<string>(), check: new Set<string>() };
    // Every pair of events left out, each of them alone, and a stop or a leap at what cannot happen.
    const selections = trace.events.flatMap((_, a) => trace.events.map((_, b) => trace.events.filter((_, index) => (a === b ? index === a : index !== a && index !== b))));
    for (const [index, events] of [trace.events, ...selections].entries()) {
      const skip = index % 2 === 0;
      const service = await createService(incident.app);
      const job = { nonce: "n", seed: trace.seed, patch: null, onInapplicable: skip ? ("skip" as const) : ("stop" as const) };
      // Also on an application that was never warmed up, as after a fresh start.
      const warmed = index % 3 === 2 ? null : await service.run({ ...job, events: incident.warmUp });
      const seen = await service.run({ ...job, events: events as typeof trace.events });
      for (const step of [...(warmed?.steps ?? []), ...seen.steps]) {
        step.notes.forEach((each: string) => said.note.add(each));
        step.resumed.forEach((each: string) => said.task.add(each));
        if (step.why !== null) said.refusal.add(step.why);
      }
      for (const { task } of seen.after.waiting) said.task.add(task);
      const { reason } = classify(incident, trace.failure, seen, skip).attempt;
      if (reason !== null) said.reason.add(reason);
      for (const { id: check } of [...(warmed === null ? [] : incident.warm(warmed.after)), ...incident.afterRepair(seen.after), ...incident.ordinary.judge(seen.after), ...incident.cleanRoom.judge(seen.after)]) said.check.add(check);
    }
    for (const [kind, texts] of Object.entries(said)) {
      assert.ok(texts.size > 0, `${id} said no ${kind}`);
      assert.deepEqual([...texts].filter((text) => !words[kind as keyof typeof said](text)), [], `${id} says a ${kind} that src/evidence/words.ts does not have`);
    }
  }
});

test("a sentence of an application is known by its form, and only with the names of its own incident in it", () => {
  const [checkout, orders] = [wordsReadOf("checkout")!, wordsReadOf("orders")!];
  assert.ok(checkout.note("the gateway takes 4200 for O-1001#2") && checkout.reason("one-charge-per-order of O-1001, found 2, stock-adds-up of LAMP, found 3"));
  for (const text of ["the gateway takes 4200 for Jane#2", "the gateway takes 4200 for O-1001#2 and Jane", "healthy, says Jane", "Jane is paid already", "O-1001 is paid already\nJane", ""]) assert.equal(checkout.note(text), false, text);
  assert.ok(orders.note('order O-101: 201 {"order":"O-101","status":"confirmed"}') && orders.note('order O-103 waits at order:O-103:stock-read, having read {"VASE":1}'));
  for (const answer of ['{"order":"Jane","status":"confirmed"}', '{"order":"O-101","customer":"O-101"}', '{"order":"Jane","order":"O-101"}', '{"order": "O-101"}', '{"order":"O-101"} Jane', "Jane", '"Jane"']) assert.equal(orders.note(`order O-101: 201 ${answer}`), false, answer);
  assert.equal(wordsReadOf("acme-billing"), null);
});

// A report that was changed and sealed anew has digests that fit. So what follows cannot rest on them.
/** Takes no filter's eye: neither an address, a token nor an id. */
const CANARY = "Jane Example 12 Harbour Street";
/** Nothing with the canary in it may leave without somebody having read it. Being refused altogether is as good. */
function keptBack(report: DiagnosisReport, what: string): "refused" | "draft" | "left out" {
  let found;
  try {
    found = release(report);
  } catch (error) {
    assert.match((error as Error).message, /^nothing was published: /, what);
    assert.ok(!(error as Error).message.includes("Jane"), `${what}: the refusal repeats it`);
    return "refused";
  }
  if (!found.text.includes("Jane")) return "left out";
  assert.equal(found.released, false, `${what} got out`);
  assert.ok(!found.unreviewed.join().includes("Jane"), `${what}: the reasons repeat it`);
  return "draft";
}

const { search: searched, captured, reset, timeline, settings, isolation } = ours.body;
const [firstStep, ...steps] = timeline!;
const [deletion, ...deletions] = searched!.oneMinimal.deletions;
const strange = "a new kind of verdict" as "clean";
for (const [what, changes, how] of [
  ["a note in the timeline", { body: { timeline: [{ ...firstStep, notes: [CANARY] }, ...steps] } }, "draft"],
  ["the name of a task that went on in the timeline", { body: { timeline: [{ ...firstStep, resumed: [CANARY] }, ...steps] } }, "draft"],
  ["the reason of a step in the timeline", { body: { timeline: [{ ...firstStep, why: CANARY }, ...steps] } }, "draft"],
  ["the name of a suspended task", { body: { captured: { ...captured, suspended: [CANARY] } } }, "draft"],
  ["the id of a check of the captured moment", { body: { captured: { ...captured, checks: [{ id: CANARY, pass: true, expected: 1, actual: 1 }] } } }, "draft"],
  ["the name of a mark of continuity", { body: { captured: { ...captured, continuity: [CANARY] } } }, "draft"],
  ["another setting", { body: { settings: { ...settings, customer: CANARY } } }, "left out"],
  ["another field of the search", { body: { search: { ...searched, customer: CANARY } } }, "left out"],
  ["the reason of a deletion", { body: { search: { ...searched, oneMinimal: { ...searched!.oneMinimal, deletions: [{ ...deletion, reason: CANARY }, ...deletions] } } } }, "draft"],
  ["what the search is missing", { body: { search: { ...searched, oneMinimal: { ...searched!.oneMinimal, missing: [`without e06: ${CANARY}`] } } } }, "draft"],
  ["why the search stopped", { body: { search: { ...searched, stopped: { by: "cancelled", why: CANARY } } } }, "draft"],
  ["another field of the isolation", { body: { isolation: { ...isolation, customer: CANARY } } }, "left out"],
  ["another field of the fresh start", { body: { reset: { ...reset, customer: CANARY } } }, "left out"],
  ["a reason of the fresh start beside a clean verdict", { body: { reset: { ...reset, strict: { verdict: "invalid", reason: CANARY } } } }, "draft"],
  ["a reason of the fresh start beside a verdict that is none", { body: { reset: { ...reset, strict: { verdict: strange, reason: CANARY } } } }, "refused"],
  ["the name of the adapter", { body: { incident: { ...ours.body.incident, adapter: CANARY } } }, "draft"],
  ["the incident that the trace names", { body: { trace: { ...recording, incident: CANARY } } }, "draft"],
  ["the reason of a replay that was invalid", { evidence: { counterfactuals: [{ ...firstReplay, verdict: "invalid", reason: CANARY }, ...replays] } }, "draft"],
  ["the reason of a replay whose verdict is none", { evidence: { counterfactuals: [{ ...firstReplay, verdict: strange, reason: CANARY }, ...replays] } }, "refused"],
  ["the subject of a broken invariant", { evidence: { counterfactuals: [{ ...firstReplay, broken: [{ invariant: "stock-adds-up", subject: CANARY, found: 1 }] }, ...replays] } }, "draft"],
  ["the name of a broken invariant", { evidence: { counterfactuals: [{ ...firstReplay, broken: [{ invariant: CANARY, subject: "LAMP", found: 1 }] }, ...replays] } }, "draft"],
  ["an event that a replay left out", { evidence: { counterfactuals: [{ ...firstReplay, removed: [CANARY] }, ...replays] } }, "draft"],
  ["a failed check of a repair", { body: { interventions: [{ ...firstRepair!, recorded: { ...firstRepair!.recorded, failedChecks: [{ id: CANARY, pass: false, expected: 1, actual: 2 }] } }, ...repairs] } }, "draft"],
  ["an error of a repair", { body: { interventions: [{ ...firstRepair!, recorded: { ...firstRepair!.recorded, error: CANARY } }, ...repairs] } }, "left out"],
  ["the id of the run", { info: { id: CANARY.replaceAll(" ", "-") } }, "draft"],
  ["the time of the run, behind a date", { info: { startedAt: `2026-01-01 (${CANARY})` } }, "refused"],
  ["how long the run took", { info: { durationMs: CANARY } }, "refused"],
] satisfies [string, object, string][]) {
  test(`a customer's name as ${what} does not get out unread, however well the digests fit`, () => assert.equal(keptBack(oursSealed(changes), what), how));
}

test("no text anywhere in a report gets out unread, whatever stands in its place, nor does a field that is added anywhere", () => {
  const report = { info, body: ours.body, evidence: ours.evidence };
  /** Every place once, where all entries of a list are one place. */
  const places = new Map<string, readonly (string | number)[]>();
  const visit = (value: unknown, path: readonly (string | number)[]): void => {
    places.set(path.map((step) => (typeof step === "number" ? "[]" : step)).join("."), path);
    if (typeof value === "object" && value !== null) for (const [name, each] of Object.entries(value)) visit(each, [...path, Array.isArray(value) ? Number(name) : name]);
  };
  visit(report, []);
  assert.ok(places.size > 150, `${places.size} places`);
  const changed = (path: readonly (string | number)[], change: (old: unknown) => unknown) => {
    const copy = structuredClone(report) as unknown as Record<string | number, unknown>;
    const holder = path.slice(0, -1).reduce<Record<string | number, unknown>>((at, step) => at[step] as Record<string | number, unknown>, copy);
    if (path.length > 0) holder[path.at(-1)!] = change(holder[path.at(-1)!]);
    return copy as unknown as typeof report;
  };
  const seen = { refused: 0, draft: 0, "left out": 0 };
  for (const [place, path] of places) {
    if (path.length === 0) continue;
    for (const change of [() => CANARY, () => [CANARY], () => ({ [CANARY]: CANARY }), (old: unknown) => (typeof old !== "object" || old === null ? CANARY : Array.isArray(old) ? [...old, CANARY] : { ...old, customer: CANARY, [CANARY]: 1 })]) {
      const next = changed(path, change);
      let sealedAnew: DiagnosisReport;
      try {
        sealedAnew = sealDiagnosis(next.info, next.body, next.evidence);
      } catch {
        continue; // Not even a report.
      }
      seen[keptBack(sealedAnew, place)]++;
    }
  }
  assert.ok(seen.refused > 50 && seen.draft > 30 && seen["left out"] > 50, JSON.stringify(seen));
});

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
