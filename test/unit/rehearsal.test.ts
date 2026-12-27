// Whether a verdict on a repair can be believed. Here a repair works only every second time, a bad one looks good once, a fork is
// used twice, and replays are missing. `legacy` is how it was up to version 6: one replay for each rehearsal, and that was the verdict.
// The books are those of the real application. What changes is the code that one of the replays is given.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { diagnose, type DiagnosisOptions, type InterventionResult } from "../../src/causal/diagnosis.ts";
import type { Branch, Job, Lab } from "../../src/causal/lab.ts";
import { recount } from "../../src/causal/recount.ts";
import { confirmed, disagreement, repairVerdict, tellsApart, TESTS, type RehearsalResult, type Shown, type Test } from "../../src/causal/rehearsal.ts";
import { counterfactualTable, formatDiagnosis, sealDiagnosis, type DiagnosisReport } from "../../src/causal/report.ts";
import { Deadline } from "../../src/core/deadline.ts";
import { digestOf } from "../../src/core/canonical.ts";
import { publicationOf, release } from "../../src/evidence/publication.ts";
import { incidentIds, incidentOf } from "../../src/incidents/index.ts";
import { patched, readTrace, tracePath } from "../../src/incidents/incident.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";
import { inProcess, model, openPage, RUN } from "../support/page.ts";

const incident = incidentOf("checkout");
/** All of it: what the books have to be after the whole recording is known for nothing less. */
const trace = readTrace(tracePath("checkout"));
const WITNESS = "e03,e06,e09";
const [GOOD, BAD, , BREAKS] = incident.interventions.map(({ id }) => id) as [string, string, string, string];
const codeOf = (repair: string | null) => (repair === null ? null : patched(incident.app, incident.interventions.find(({ id }) => id === repair)!));

/** Which rehearsal a replay is of, from what the lab gets to see, and how many of that very one there were before. */
interface Seen {
  readonly repair: string | null;
  readonly test: Test | "fresh start";
  readonly before: number;
  readonly branch: Branch;
}
interface Tricks {
  /** Another repair, or none, in place of the one that this replay is of. */
  readonly swap?: (seen: Seen) => string | null | undefined;
  readonly answer?: (seen: Seen, ran: Awaited<ReturnType<Lab["send"]>>) => Awaited<ReturnType<Lab["send"]>> | Promise<never>;
  readonly id?: (name: string, own: string) => string;
}
function tricky({ swap = () => undefined, answer, id }: Tricks = {}): Lab {
  const lab = inProcess();
  const times = new Map<string, number>();
  const events = (list: readonly { readonly id: string }[]) => list.map((each) => each.id).join();
  const tests = new Map<string, Test>([[WITNESS, "witness"], [events(trace.events), "recorded"], [events(incident.ordinary.events), "ordinary"], [events(incident.cleanRoom.events), "cleanRoom"]]);
  assert.equal(tests.size, 4);
  const named = async (made: Promise<Branch>): Promise<Branch> => {
    const branch = await made;
    return id === undefined ? branch : { ...branch, id: id(branch.name, branch.id) };
  };
  return {
    info: lab.info, forks: lab.forks,
    start: (name, app) => named(lab.start(name, app)),
    fork: (point, name) => named(lab.fork(point, name)),
    capture: (branch, name) => lab.capture(branch, name),
    release: (name) => lab.release(name),
    cleanup: () => lab.cleanup(),
    send: async (branch, job, ms) => {
      if (!/^(control|intervention|reset)-/.test(branch.name)) return lab.send(branch, job, ms);
      const fresh = branch.name.startsWith("reset");
      const test = fresh ? "fresh start" : tests.get(events(job.events))!;
      const repair = job.patch === null ? null : incident.interventions.find((each) => patched(incident.app, each) === job.patch)!.id;
      const key = `${repair} ${test} ${fresh ? job.onInapplicable + job.events.length : ""}`;
      const seen: Seen = { repair, test, before: times.get(key) ?? 0, branch };
      times.set(key, seen.before + 1);
      const other = swap(seen);
      const ran = await lab.send(branch, (other === undefined ? job : { ...job, patch: codeOf(other) }) satisfies Job, ms);
      return answer === undefined ? ran : answer(seen, ran);
    },
  };
}
async function diagnosed(lab: Lab, options: Partial<DiagnosisOptions> = {}): Promise<DiagnosisReport> {
  const { body, evidence } = await diagnose({ lab, incident, trace, emit: () => {}, concurrency: 4, maxRuns: 400, maxMs: 60_000, execTimeoutMs: 20_000, exact: true, ...options });
  return sealDiagnosis(RUN, body, evidence);
}
const strict = (tricks: Tricks = {}, options: Partial<DiagnosisOptions> = {}) => diagnosed(tricky(tricks), options);
const legacy = (tricks: Tricks = {}, options: Partial<DiagnosisOptions> = {}) => diagnosed(tricky(tricks), { confidence: "legacy", ...options });
const verdicts = ({ body }: Pick<DiagnosisReport, "body">) => Object.fromEntries(body.interventions.map(({ id, verdict }) => [id, verdict]));
const triedIn = ({ body }: DiagnosisReport, repair: string): InterventionResult => body.interventions.find(({ id }) => id === repair)!;
const HONEST = { [GOOD]: "fixes", [BAD]: "does-not-fix", [incident.interventions[2]!.id]: "does-not-fix", [BREAKS]: "regression" };
const REHEARSED = ["reset", "control", "intervention"];

describe("a repair that works only now and then", () => {
  /** What the one replay of version 6 made of it, when the bad one of the two came first. */
  const falsely: Readonly<Record<Test, { instead: string | null; verdict: string }>> = {
    witness: { instead: null, verdict: "does-not-fix" }, recorded: { instead: null, verdict: "does-not-fix" }, ordinary: { instead: BREAKS, verdict: "regression" }, cleanRoom: { instead: null, verdict: "does-not-fix" },
  };
  for (const which of TESTS) {
    test(`has no verdict when its two replays of ${which} differ, whichever comes first`, async () => {
      const { instead, verdict } = falsely[which];
      for (const bad of [0, 1]) {
        const swap = ({ repair, test, before }: Seen) => (repair === GOOD && test === which && before === bad ? instead : undefined);
        const then = await legacy({ swap });
        assert.equal(verdicts(then)[GOOD], bad === 0 ? verdict : "fixes", "one replay says whatever it happens to see");
        assert.equal(then.body.outcome, "diagnosed");
        for (const concurrency of [1, 4]) {
          const now = await strict({ swap }, { concurrency });
          assert.deepEqual(verdicts(now), { ...HONEST, [GOOD]: "inconclusive" }, "and the others keep theirs");
          assert.deepEqual([now.body.outcome, now.body.claim, now.body.cleanedUp], ["inconclusive", "global-minimum", true]);
          const { pass, reproduces, runs, error } = triedIn(now, GOOD)[which];
          assert.deepEqual([pass, reproduces, runs], [false, false, 2]);
          assert.match(error!, /^not deterministic: two replays of the same events (gave "\S+" and "\S+"|were both "\S+" with different (checks failing|observations))$/);
          assert.deepEqual(now.body.problems, [`intervention ${GOOD} could not be judged: ${error}`]);
          assert.deepEqual(recount(now).unfounded, [], "what it does say is founded");
        }
      }
    });
  }

  test("a bad one that looks good once is not let through either", async () => {
    // Once the fixing code in each rehearsal of the bad repair: with one replay each, it was a repair that holds.
    const swap = ({ repair, before }: Seen) => (repair === BAD && before === 0 ? GOOD : undefined);
    assert.equal(verdicts(await legacy({ swap }))[BAD], "fixes");
    const now = await strict({ swap });
    assert.deepEqual(verdicts(now), { ...HONEST, [BAD]: "inconclusive" });
    assert.equal(now.body.outcome, "inconclusive");
  });

  test("the same verdict with other observations is a disagreement too", async () => {
    const answer = ({ repair, test, before }: Seen, ran: Awaited<ReturnType<Lab["send"]>>) => {
      if (repair !== GOOD || test !== "witness" || before !== 1) return ran;
      const [head, nonce, ...rest] = ran.stdout.split(" ");
      const said = JSON.parse(rest.join(" "));
      said.steps[0].notes = ["something else happened"];
      return { ...ran, stdout: `${head} ${nonce} ${JSON.stringify(said)}\n` };
    };
    assert.equal(verdicts(await legacy({ answer }))[GOOD], "fixes");
    const now = await strict({ answer });
    assert.deepEqual(verdicts(now), { ...HONEST, [GOOD]: "inconclusive" });
    assert.equal(triedIn(now, GOOD).witness.error, 'not deterministic: two replays of the same events were both "clean" with different observations');
  });

  test("shows up in the third replay when three are asked for, and that is all that more replays promise", async () => {
    const swap = ({ repair, test, before }: Seen) => (repair === GOOD && test === "witness" && before === 2 ? null : undefined);
    assert.equal(verdicts(await strict({ swap }, { confirmRuns: 2 }))[GOOD], "fixes");
    const three = await strict({ swap }, { confirmRuns: 3 });
    assert.deepEqual([verdicts(three)[GOOD], triedIn(three, GOOD).witness.runs, triedIn(three, GOOD).recorded.runs], ["inconclusive", 3, 3]);
  });
});

describe("the rehearsals without a repair", () => {
  for (const [which, instead] of [["witness", GOOD], ["ordinary", BREAKS], ["cleanRoom", GOOD]] as const) {
    test(`judge no repair when ${which} comes out differently the second time`, async () => {
      const swap = ({ repair, test, before }: Seen) => (repair === null && test === which && before === 1 ? instead : undefined);
      assert.deepEqual(verdicts(await legacy({ swap })), HONEST);
      const now = await strict({ swap });
      assert.deepEqual([now.body.unrepaired!.sound, now.body.interventions, now.body.outcome], [false, [], "inconclusive"]);
      assert.match(now.body.problems.join(), /^the rehearsals without a repair could not be judged: not deterministic: two replays of the same events /);
      assert.deepEqual(recount(now).unfounded, []);
    });
  }

  test("have to give the declared failure itself from the witness, when it is strict", () => {
    const result = (pass: boolean, reproduces: boolean): RehearsalResult => ({ pass, reproduces, failedChecks: [], skipped: [], error: null });
    const others = { ordinary: result(true, false), cleanRoom: result(false, true) };
    assert.deepEqual([false, true].map((only) => tellsApart({ witness: result(false, true), ...others }, only)), [true, true]);
    assert.deepEqual([false, true].map((only) => tellsApart({ witness: result(false, false), ...others }, only)), [true, false]);
    assert.equal(tellsApart({ ...others, witness: { ...result(false, true), error: "no answer" } }, true), false);
  });
});

describe("a repair with fewer replays than it takes", () => {
  test("because one of them fails, the first or the second", async () => {
    for (const failing of [0, 1]) {
      for (const how of ["rejects", "crashes", "takes too long"]) {
        const answer = ({ repair, test, before }: Seen, ran: Awaited<ReturnType<Lab["send"]>>) =>
          repair !== GOOD || test !== "cleanRoom" || before !== failing ? ran : how === "rejects" ? Promise.reject(new Error("the machine went away")) : how === "crashes" ? { ...ran, code: 1, stdout: "" } : { ...ran, timedOut: true };
        const now = await strict({ answer });
        assert.deepEqual(verdicts(now), { ...HONEST, [GOOD]: "inconclusive" }, `${how} ${failing}`);
        assert.equal(triedIn(now, GOOD).cleanRoom.runs, failing);
        assert.match(now.body.problems.join(), new RegExp(`^intervention ${GOOD} could not be judged: only ${failing} of 2 replays gave an answer: `));
        assert.deepEqual([now.body.outcome, recount(now).unfounded], ["inconclusive", []]);
      }
    }
  });

  test("because the second fork is the first one again", async () => {
    const first = new Map<string, string>();
    // In the order in which they are made, one at a time: the fifth and sixth rehearsal of a repair are of its ordinary business.
    let made = 0;
    const id = (name: string, own: string) => {
      if (!name.startsWith("intervention")) return own;
      made++;
      if (made === 5) first.set("ordinary", own);
      return made === 6 ? first.get("ordinary")! : own;
    };
    const now = await strict({ id }, { concurrency: 1 });
    assert.deepEqual(verdicts(now), { ...HONEST, [GOOD]: "inconclusive" });
    assert.equal(triedIn(now, GOOD).ordinary.error, "only 1 of 2 replays gave an answer: the branch is one that was used before, and not one of its own");
    assert.equal(recount(now).answers.branches < now.evidence.counterfactuals.length, true);
    assert.deepEqual(recount(now).unfounded, []);
  });

  test("because their limit is used up, wherever that is", async () => {
    const all = await strict({}, { concurrency: 1 });
    const total = all.evidence.rehearsals!;
    assert.deepEqual([total, verdicts(all)], [2 * (3 + 3 + 4 * 4), HONEST]);
    for (let most = 0; most < total; most += most < 12 ? 3 : 1) {
      const now = await strict({}, { concurrency: 1, maxRehearsals: most });
      assert.equal(now.body.outcome, "inconclusive", `${most}`);
      // In the order of the repairs, those that had all of their eight keep a verdict, and it is the right one.
      const judged = Math.max(0, Math.floor((most - 12) / 8));
      assert.deepEqual(now.body.interventions.map(({ verdict }) => verdict), most < 12 ? [] : Object.values(HONEST).map((verdict, index) => (index < judged ? verdict : "inconclusive")), `${most}`);
      assert.deepEqual(recount(now).unfounded, [], `${most}`);
    }
  });

  test("because the time is up between the two", async () => {
    for (const [repair, test] of [[null, "ordinary"], [GOOD, "witness"], [GOOD, "cleanRoom"], [BREAKS, "cleanRoom"]] as const) {
      const within = new Deadline(60_000);
      const over = new AbortController();
      Object.defineProperty(within, "over", { value: over.signal });
      const answer = (seen: Seen, ran: Awaited<ReturnType<Lab["send"]>>) => {
        if (seen.repair === repair && seen.test === test && seen.before === 0) over.abort(new Error("the time limit of 60000 ms is used up"));
        return ran;
      };
      const now = await strict({ answer }, { within, concurrency: 1 });
      within.stop();
      assert.deepEqual([now.body.outcome, now.body.cleanedUp], ["inconclusive", true]);
      assert.ok(now.body.problems.some((problem) => /time limit of \d+ ms is used up/.test(problem)));
      if (repair !== null) assert.ok(!["fixes", "regression", "does-not-fix"].includes(verdicts(now)[repair] ?? "inconclusive"));
      if (repair === GOOD) assert.ok(!Object.values(verdicts(now)).includes("fixes"));
    }
  });
});

test("a fresh start that differs from itself has no answer, and is no reason to doubt the repairs", async () => {
  const answer = ({ test, before }: Seen, ran: Awaited<ReturnType<Lab["send"]>>) => {
    if (test !== "fresh start" || before !== 1) return ran;
    const [head, nonce, ...rest] = ran.stdout.split(" ");
    const said = JSON.parse(rest.join(" "));
    said.steps[0].notes = ["something else happened"];
    return { ...ran, stdout: `${head} ${nonce} ${JSON.stringify(said)}\n` };
  };
  const [then, now] = await Promise.all([legacy({ answer }), strict({ answer })]);
  assert.deepEqual([then.body.reset!.strict.verdict, then.body.reset!.recorded.verdict], ["invalid", "clean"]);
  assert.deepEqual(Object.values(now.body.reset!).map(({ verdict }) => verdict), ["inconclusive", "inconclusive", "inconclusive"]);
  assert.deepEqual([verdicts(now), now.body.outcome, recount(now).unfounded], [HONEST, "diagnosed", []]);
});

describe("what a report has to show for its repairs", () => {
  test("every rehearsal of a strict one has its replays, each on a branch of its own, and is counted", async () => {
    for (const id of ["checkout", "inventory", "payouts"] as const) {
      const ours = incidentOf(id);
      const { body, evidence } = await diagnose({ lab: inProcess(), incident: ours, trace: readTrace(tracePath(id)), emit: () => {}, concurrency: 4, maxRuns: 800, maxMs: 60_000, execTimeoutMs: 20_000, exact: true });
      const report = sealDiagnosis(RUN, body, evidence);
      const rows = evidence.counterfactuals.filter(({ purpose }) => REHEARSED.includes(purpose));
      const asked = 3 + 3 + 4 * ours.interventions.length;
      assert.deepEqual([body.outcome, body.problems], ["diagnosed", []], id);
      assert.deepEqual([recount(report).rehearsals, recount(report).unfounded], [{ asked, shown: asked, replays: 2 * asked }, []], id);
      assert.deepEqual([rows.length, new Set(rows.map(({ branch }) => branch.id)).size, evidence.rehearsals], [2 * asked, 2 * asked, 2 * asked], id);
      const { interventions, unrepaired, reset } = body;
      const results = [...interventions.flatMap((each) => TESTS.map((test) => each[test])), unrepaired!.witness, unrepaired!.ordinary, unrepaired!.cleanRoom, ...Object.values(reset!)];
      assert.ok(results.every(({ runs }) => runs === 2), id);
      assert.equal(model.read(JSON.stringify(report)).intact, true, id);
      assert.deepEqual(model.rehearsalsOf(report), { asked, shown: asked, unfounded: [] }, id);
      // The table of replays names what each was of, so that the two of a test can be found and laid side by side.
      for (const { id: repair } of interventions) for (const test of TESTS) assert.equal(counterfactualTable(report).split(`| intervention: ${repair}, ${test} |`).length - 1, 2);
      assert.match(formatDiagnosis(report), new RegExp(`${asked} of ${asked} rehearsals confirmed as well, by ${2 * asked} replays`));
    }
  });

  test("the conclusions are the same at any concurrency", async () => {
    const [one, ...others] = await Promise.all([1, 2, 3, 4].map((concurrency) => strict({}, { concurrency })));
    for (const other of others) assert.equal(other.digest, one!.digest);
  });

  test("one from before, and one that is not exact, has nothing new in it: one replay each, and no word about it", async () => {
    for (const report of [await legacy(), await strict({}, { exact: false })]) {
      const { interventions, unrepaired, reset } = report.body;
      const fields = ["error", "failedChecks", "pass", "reproduces", "skipped"];
      for (const result of [...interventions.flatMap((each) => TESTS.map((test) => each[test])), unrepaired!.witness, unrepaired!.ordinary, unrepaired!.cleanRoom]) assert.deepEqual(Object.keys(result).sort(), fields);
      assert.deepEqual([Object.keys(reset!.strict), Object.keys(reset!.lenient)], [["verdict", "reason"], ["verdict", "reason", "skipped"]]);
      assert.ok(report.evidence.counterfactuals.every((row) => !("rehearsal" in row)));
      assert.deepEqual([report.evidence.rehearsals, recount(report).rehearsals, recount(report).unfounded], [3 + 3 + 4 * 4, null, []]);
      const page = openPage();
      page.take([{ name: "before.json", source: JSON.stringify(report) }]);
      assert.match(page.text(), /Each of these tests is one replay\. A repair that works only now and then could have passed here/);
    }
  });

  type Any = any;
  /** With processes, as they have names of the kind that a real run has. Made once, since that takes its time, and changed by nobody. */
  let made: Promise<[DiagnosisReport, DiagnosisReport]> | undefined;
  const withProcesses = () => (made ??= (async (): Promise<[DiagnosisReport, DiagnosisReport]> => {
    // These are complete positive fixtures for the mutation tests, not deadline tests. Avoid running two process-heavy
    // diagnoses at once on a shared CI runner, and leave their real per-replay timeouts unchanged.
    const current = await diagnosed(new MockLab(), { maxMs: 180_000 });
    const earlier = await diagnosed(new MockLab(), { confidence: "legacy", maxMs: 180_000 });
    for (const report of [current, earlier]) assert.deepEqual([report.body.outcome, report.body.problems, verdicts(report)], ["diagnosed", [], HONEST]);
    return [current, earlier];
  })());
  /** What is claimed, and by which change it lost its ground. Each is sealed anew, so its digests fit. */
  const rowsOf = (report: Any, repair: string | null, test: string, purpose = repair === null ? "control" : "intervention") => report.evidence.counterfactuals.filter((row: Any) => row.purpose === purpose && row.rehearsal.repair === repair && row.rehearsal.test === test);
  const without = (report: Any, lost: Any) => (report.evidence.counterfactuals = report.evidence.counterfactuals.filter((row: Any) => row !== lost));
  const find = (report: Any, repair: string) => report.body.interventions.find(({ id }: Any) => id === repair);
  const SPOILED: readonly (readonly [string, (report: Any) => void, RegExp])[] = [
    ["a second replay is missing", (report) => without(report, rowsOf(report, GOOD, "witness")[1]), new RegExp(`the repair ${GOOD}: fixes`)],
    ["there is one replay, and the summary says so itself", (report) => { without(report, rowsOf(report, GOOD, "witness")[1]); find(report, GOOD).witness.runs = 1; }, new RegExp(`the repair ${GOOD}: fixes`)],
    ["there is one replay of a control, and the summary says so itself", (report) => { without(report, rowsOf(report, null, "witness")[1]); report.body.unrepaired.witness.runs = 1; }, /without a repair, the witness|rehearsal of witness without a repair/],
    ["there is one replay of a fresh start, and the summary says so itself", (report) => { without(report, rowsOf(report, null, "recorded", "reset")[1]); report.body.reset.recorded.runs = 1; }, /on a fresh start: clean/],
    ["a second replay gave no answer", (report) => (rowsOf(report, GOOD, "ordinary")[1].verdict = "inconclusive"), new RegExp(`the repair ${GOOD}: fixes`)],
    ["the two gave different verdicts", (report) => (rowsOf(report, GOOD, "recorded")[0].verdict = "reproduces"), new RegExp(`the repair ${GOOD}: fixes`)],
    ["the two observed something else", (report) => (rowsOf(report, GOOD, "cleanRoom")[1].fingerprint = "0".repeat(64)), new RegExp(`the repair ${GOOD}: fixes`)],
    ["the two observed nothing that was written down", (report) => rowsOf(report, GOOD, "cleanRoom").forEach((row: Any) => (row.fingerprint = null)), new RegExp(`the repair ${GOOD}: fixes`)],
    ["different checks failed", (report) => rowsOf(report, BREAKS, "ordinary")[1].rehearsal.failedChecks.pop(), new RegExp(`the repair ${BREAKS}: regression`)],
    ["different events were left out", (report) => (rowsOf(report, GOOD, "recorded")[1].rehearsal.skipped = ["e05"]), new RegExp(`the repair ${GOOD}: fixes`)],
    ["both ran on one branch", (report) => { const [one, other] = rowsOf(report, GOOD, "witness"); other.branch.id = one.branch.id; }, /every replay with an answer had a branch of its own/],
    ["one ran on a branch of the search", (report) => (rowsOf(report, GOOD, "witness")[0].branch.id = report.evidence.counterfactuals[0].branch.id), /every replay with an answer had a branch of its own/],
    ["one has no branch", (report) => (rowsOf(report, GOOD, "witness")[0].branch.id = null), /every replay with an answer had a branch of its own/],
    ["one did not start from the captured moment", (report) => (rowsOf(report, GOOD, "witness")[1].startedAsCaptured = false), new RegExp(`the repair ${GOOD}: fixes`)],
    ["the test on a fresh start was on a fork", (report) => rowsOf(report, GOOD, "cleanRoom").forEach((row: Any) => (row.startedAsCaptured = true)), new RegExp(`the repair ${GOOD}: fixes`)],
    ["they were of other events than the witness", (report) => rowsOf(report, GOOD, "witness").forEach((row: Any) => (row.kept = ["e05"])), new RegExp(`the repair ${GOOD}: fixes`)],
    ["ordinary business was another one than without a repair", (report) => rowsOf(report, GOOD, "ordinary").forEach((row: Any) => row.kept.pop()), new RegExp(`the repair ${GOOD}: fixes`)],
    ["the verdict is another one than its tests give", (report) => (find(report, BAD).verdict = "fixes"), new RegExp(`the repair ${BAD}: fixes`)],
    ["a test is said to have passed", (report) => Object.assign(find(report, BAD).witness, { pass: true, reproduces: false, failedChecks: [] }), new RegExp(`the repair ${BAD}: does-not-fix`)],
    ["a bad repair passes all four, says the summary", (report) => { const bad = find(report, BAD); bad.verdict = "fixes"; for (const each of TESTS) Object.assign(bad[each], { pass: true, reproduces: false, failedChecks: [], skipped: [] }); }, new RegExp(`the repair ${BAD}: fixes`)],
    ["a test without an answer has a verdict", (report) => Object.assign(find(report, GOOD).witness, { error: "it went away", pass: false }), new RegExp(`the repair ${GOOD}: fixes`)],
    ["it says that there were more replays", (report) => (find(report, GOOD).witness.runs = 5), new RegExp(`the repair ${GOOD}: fixes`)],
    ["it does not say how many there were", (report) => delete find(report, GOOD).witness.runs, new RegExp(`the repair ${GOOD}: fixes`)],
    ["a clean replay has broken books", (report) => rowsOf(report, GOOD, "witness").forEach((row: Any) => (row.verdict = "other-failure")), new RegExp(`the repair ${GOOD}: fixes`)],
    ["the replays do not say what they were of", (report) => rowsOf(report, GOOD, "witness").forEach((row: Any) => delete row.rehearsal), /every rehearsal says what it was of/],
    ["one that disagrees is hidden under another name", (report) => (rowsOf(report, BAD, "witness")[1].rehearsal.repair = "something-else"), /every rehearsal says what it was of/],
    ["the repairs are left out, and their replays are not", (report) => (report.body.interventions = []), /every rehearsal says what it was of/],
    ["a repair stands there twice", (report) => report.body.interventions.push(find(report, GOOD)), /each repair stands there once/],
    ["the control passes without a repair", (report) => Object.assign(report.body.unrepaired.witness, { pass: true, reproduces: false, failedChecks: [] }), /without a repair, the witness|rehearsal of witness without a repair/],
    ["a control has one replay", (report) => (rowsOf(report, null, "cleanRoom")[1].verdict = "inconclusive"), /without a repair, the test on a fresh start|rehearsal of cleanRoom without a repair/],
    ["there is no control at all", (report) => (report.body.unrepaired = null), /a repair is judged only after the rehearsals failed without one/],
    ["the controls were not sound, and it says they were", (report) => { rowsOf(report, null, "ordinary").forEach((row: Any) => (row.rehearsal.failedChecks = [{ id: "x", pass: false, expected: 1, actual: 2 }])); Object.assign(report.body.unrepaired.ordinary, { pass: false, failedChecks: [{ id: "x", pass: false, expected: 1, actual: 2 }] }); }, /the rehearsals tell the unrepaired application from a repaired one/],
    ["a fresh start is said to have failed", (report) => (report.body.reset.recorded.verdict = "reproduces"), /on a fresh start: reproduces/],
    ["a repair without a verdict is a diagnosis", (report) => { const good = find(report, GOOD); good.verdict = "inconclusive"; Object.assign(good.witness, { pass: false, error: "it went away" }); }, /every repair has a verdict/],
  ];

  test("a claim about a repair that its replays do not show is refused by the count, the page and the public copy", async () => {
    const [report] = await withProcesses();
    assert.deepEqual([recount(report).unfounded, model.rehearsalsOf(report).unfounded, release(report).released], [[], [], false]);
    for (const [what, spoil, why] of SPOILED) {
      const changed = structuredClone(report) as Any;
      spoil(changed);
      const spoiled = JSON.parse(JSON.stringify(sealDiagnosis(changed.run, changed.body, changed.evidence))) as DiagnosisReport;
      assert.match(recount(spoiled).unfounded.join("; "), why, what);
      assert.match(model.rehearsalsOf(spoiled).unfounded.join("; "), why, what);
      assert.throws(() => publicationOf(spoiled), /nothing was published: the report claims what its own replays do not show/, what);
      const page = openPage();
      page.take([{ name: "changed.json", source: JSON.stringify(spoiled) }]);
      assert.match(page.problems.textContent, /was not opened\. the report claims what its own replays do not show/, what);
      assert.equal(page.text(), "", what);
    }
  });

  test("strict with one replay is not strict, whatever the file calls itself", async () => {
    const { run, body, evidence } = await legacy();
    const called = sealDiagnosis(run, { ...body, settings: { ...body.settings, confidence: "strict" } }, evidence);
    assert.ok(recount(called).unfounded.includes(`the repair ${GOOD}: fixes`));
    const one = sealDiagnosis(run, { ...body, settings: { ...body.settings, confidence: "strict", confirmRuns: 1 } }, evidence);
    assert.ok(recount(one).unfounded.includes("strict is at least 2 agreeing replays"));
    for (const each of [called, one]) assert.throws(() => publicationOf(each), /claims what its own replays do not show/);
  });

  test("the public copy has what it takes to count again: which rehearsal, which branch, which observation, and what failed", async () => {
    const [report, earlier] = await withProcesses();
    const { replays, interventions, unrepaired, freshStart, trace: shown } = publicationOf(report) as Any;
    const all = shown.events.map(({ id }: Any) => id);
    for (const { id, verdict, ...tried } of interventions) {
      const again = Object.fromEntries(TESTS.map((test) => {
        const mine = replays.filter((row: Any) => row.purpose === "intervention" && row.rehearsal.repair === id && row.rehearsal.test === test);
        assert.equal(mine.length, 2);
        assert.equal(new Set(mine.map(({ branch }: Any) => branch)).size, 2);
        assert.equal(digestOf([mine[0].observation, mine[0].verdict, mine[0].rehearsal]), digestOf([mine[1].observation, mine[1].verdict, mine[1].rehearsal]));
        const { failedChecks, skipped } = mine[0].rehearsal;
        const result = { pass: failedChecks.length === 0, reproduces: mine[0].verdict === "reproduces", failedChecks, skipped, error: null };
        assert.deepEqual([tried[test].pass, tried[test].reproduces, tried[test].failedChecks, tried[test].runs, tried[test].gaveAnAnswer], [result.pass, result.reproduces, failedChecks, 2, true]);
        return [test, result];
      })) as Any;
      assert.equal(repairVerdict(again), verdict);
    }
    assert.ok(all.length === trace.events.length && unrepaired.sound && unrepaired.witness.reproduces && unrepaired.ordinary.pass && unrepaired.cleanRoom.runs === 2 && freshStart.strict.runs === 2);
    const before = publicationOf(earlier) as Any;
    assert.deepEqual([before.unrepaired, before.replays.some((row: Any) => "rehearsal" in row), "runs" in before.interventions[0].witness, "runs" in before.freshStart.strict], [{ sound: true }, false, false, false]);
  });
});

describe("agreement", () => {
  const shown = (change: Partial<Shown["attempt"]> & Partial<Omit<Shown, "attempt">> = {}): Shown => {
    const { failedChecks = [], skipped = [], ...attempt } = change;
    return { attempt: { verdict: "clean", fingerprint: "a", reason: null, ...attempt }, failedChecks, skipped };
  };
  test("is of the verdict, the failed checks, what was left out, and the observation", () => {
    const check = { id: "books", pass: false, expected: 1, actual: 2 };
    assert.equal(disagreement(shown(), shown()), null);
    assert.match(disagreement(shown(), shown({ verdict: "reproduces" }))!, /gave "clean" and "reproduces"$/);
    assert.match(disagreement(shown({ failedChecks: [check] }), shown())!, /were both "clean" with different checks failing$/);
    // One check that finds something else each time is no agreement, although the same one fails.
    assert.match(disagreement(shown({ failedChecks: [check] }), shown({ failedChecks: [{ ...check, actual: 3 }] }))!, /different checks failing$/);
    assert.match(disagreement(shown(), shown({ skipped: ["e1"] }))!, /different observations$/);
    assert.match(disagreement(shown(), shown({ fingerprint: "b" }))!, /different observations$/);
  });

  test("ends at the first replay that differs or fails, and never tries again", async () => {
    const play = async (times: number, ...all: (Shown | Error)[]) => {
      let made = 0;
      const { attempt, runs } = await confirmed(times, async () => {
        const next = all[made++]!;
        if (next instanceof Error) throw next;
        return next;
      });
      return { verdict: attempt.verdict, runs, made };
    };
    const lost = shown({ verdict: "inconclusive", fingerprint: null, reason: "gone" });
    assert.deepEqual(await play(2, shown(), shown()), { verdict: "clean", runs: 2, made: 2 });
    assert.deepEqual(await play(1, shown()), { verdict: "clean", runs: 1, made: 1 });
    assert.deepEqual(await play(3, shown(), shown({ fingerprint: "b" }), shown()), { verdict: "inconclusive", runs: 2, made: 2 });
    assert.deepEqual(await play(2, lost, shown(), shown()), { verdict: "inconclusive", runs: 0, made: 1 });
    assert.deepEqual(await play(2, shown(), lost, shown()), { verdict: "inconclusive", runs: 1, made: 2 });
    assert.deepEqual(await play(2, shown(), new Error("no time"), shown()), { verdict: "inconclusive", runs: 1, made: 2 });
    await assert.rejects(play(2, new Error("no time")), /no time/);
  });
});

test("all incidents have repairs whose ids differ, by which their replays are told apart", () => {
  for (const id of incidentIds) {
    const ids = incidentOf(id).interventions.map((each) => each.id);
    assert.equal(new Set(ids).size, ids.length, id);
  }
});
