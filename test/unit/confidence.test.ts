// Whether "nothing shorter gives the failure" can be believed. Every trace here is made up, and so is what a replay shows: a
// failure that comes and goes, one verdict with two observations, replays that end early. `legacy` is how it was up to version 6.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { diagnose } from "../../src/causal/diagnosis.ts";
import type { Lab } from "../../src/causal/lab.ts";
import { recount } from "../../src/causal/recount.ts";
import { formatDiagnosis, sealDiagnosis, type DiagnosisReport } from "../../src/causal/report.ts";
import { search, type Attempt, type SearchOptions, type Verdict } from "../../src/causal/search.ts";
import type { TraceEvent } from "../../src/causal/trace.ts";
import { publicationOf } from "../../src/evidence/publication.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";
import { diagnosisOf, inProcess, model, openPage } from "../support/page.ts";

const events = (count: number): TraceEvent[] => Array.from({ length: count }, (_, index) => ({ id: `e${index + 1}`, action: "x", deps: [], args: {} }));
const shows = (verdict: Verdict, fingerprint: string = verdict): Attempt => ({ verdict, fingerprint, reason: null });
const has = (ids: readonly string[], ...wanted: string[]) => wanted.every((id) => ids.includes(id));
/** e1 and e2 together give the failure, and in the end that is the witness. */
const usual = (ids: readonly string[]) => shows(has(ids, "e1", "e2") ? "reproduces" : "clean");

/** `show` gets the events, and how often exactly these were replayed before. That is the same at any concurrency. */
async function find(show: (ids: readonly string[], before: number) => Attempt | Promise<Attempt>, options: Partial<SearchOptions> = {}) {
  const asked = new Map<string, number>();
  const result = await search({
    events: events(5), concurrency: 2, maxRuns: 10_000, maxMs: 30_000, exact: true, ...options,
    evaluate: async (ids) => {
      const before = asked.get(ids.join()) ?? 0;
      asked.set(ids.join(), before + 1);
      await new Promise(setImmediate);
      return await show(ids, before);
    },
  });
  return { ...result, asked };
}
const everyConcurrency = [1, 2, 3, 4];
const comparable = ({ runs: _runs, charged: _charged, remembered: _remembered, asked: _asked, ...rest }: Awaited<ReturnType<typeof find>>) => rest;

describe("a shorter trace that fails only now and then", () => {
  // Clean the first time and the failure the second: a shorter witness than the one that is found, if anybody looked twice.
  const alternates = (ids: readonly string[], before: number) => (ids.join() === "e4" && before % 2 === 1 ? shows("reproduces") : usual(ids));

  test("passed for clean with one replay, and a global minimum was claimed that is none", async () => {
    const { exact, oneMinimal, asked } = await find(alternates, { confidence: "legacy" });
    assert.deepEqual([exact!.globalMinimum, exact!.unresolved, oneMinimal.proven, asked.get("e4")], [true, [], true, 1]);
    assert.deepEqual([exact!.lengths, exact!.missing], [undefined, undefined]);
  });

  test("leaves the claim open when it is strict, at any concurrency", async () => {
    for (const concurrency of everyConcurrency) {
      const { exact, oneMinimal, witness, stopped } = await find(alternates, { concurrency });
      assert.deepEqual([witness, oneMinimal.proven, stopped], [["e1", "e2"], true, null], `${concurrency} at once`);
      assert.deepEqual([exact!.globalMinimum, exact!.exhaustedThrough, exact!.unresolved], [false, 0, [["e4"]]]);
      assert.deepEqual(exact!.lengths, [{ events: 0, admissible: 1, ruledOut: 1 }, { events: 1, admissible: 5, ruledOut: 4 }]);
      assert.deepEqual(exact!.missing, ['only e4: not deterministic: two replays of the same events gave "clean" and "reproduces"']);
    }
  });

  test("the other way round it is no witness either: once the failure, then clean", async () => {
    const show = (ids: readonly string[], before: number) => (ids.join() === "e4" && before === 0 ? shows("reproduces") : usual(ids));
    // Taken at its word, it was the new witness, and then no claim about it held.
    const legacy = await find(show, { confidence: "legacy" });
    assert.deepEqual([legacy.witness, legacy.oneMinimal.proven, legacy.exact!.globalMinimum], [["e4"], false, false]);
    const { witness, oneMinimal, exact } = await find(show);
    assert.deepEqual([witness, oneMinimal.proven, exact!.globalMinimum, exact!.unresolved], [["e1", "e2"], true, false, [["e4"]]]);
  });

  test("is found in the third replay when three are asked for, and that is all that more replays promise", async () => {
    const third = (ids: readonly string[], before: number) => (ids.join() === "e4" && before === 2 ? shows("reproduces") : usual(ids));
    assert.equal((await find(third, { confirmRuns: 2 })).exact!.globalMinimum, true);
    const { exact } = await find(third, { confirmRuns: 3 });
    assert.deepEqual([exact!.globalMinimum, exact!.unresolved], [false, [["e4"]]]);
  });
});

test("one verdict with two observations is a disagreement, for a shorter trace as for any other", async () => {
  const twoFaced = (ids: readonly string[], before: number) => (ids.join() === "e5" ? shows("clean", `books ${before}`) : usual(ids));
  assert.equal((await find(twoFaced, { confidence: "legacy" })).exact!.globalMinimum, true);
  for (const concurrency of everyConcurrency) {
    const { exact } = await find(twoFaced, { concurrency });
    assert.deepEqual([exact!.globalMinimum, exact!.unresolved], [false, [["e5"]]]);
    assert.match(exact!.missing!.join(), /only e5: not deterministic: two replays of the same events were both "clean" with different observations/);
  }
});

describe("a shorter trace that was replayed less often than the claim needs", () => {
  test("because the second replay keeps failing", async () => {
    const failing = (ids: readonly string[], before: number) => (ids.join() === "e3" && before > 0 ? Promise.reject(new Error("the branch did not start")) : usual(ids));
    assert.equal((await find(failing, { confidence: "legacy" })).exact!.globalMinimum, true);
    for (const concurrency of everyConcurrency) {
      const { exact } = await find(failing, { concurrency });
      assert.deepEqual([exact!.globalMinimum, exact!.missing], [false, ["only e3: only 1 of 2 replays gave an answer: the branch did not start"]]);
    }
  });

  test("because the budget ran out between the two, at every place where that can be, and alike at any concurrency", async () => {
    const whole = await find(usual, { concurrency: 4 });
    assert.deepEqual([whole.exact!.globalMinimum, whole.stopped], [true, null]);
    let inTheMiddle = 0;
    for (let maxRuns = 1; maxRuns <= whole.charged; maxRuns++) {
      const found = await Promise.all(everyConcurrency.map((concurrency) => find(usual, { concurrency, maxRuns })));
      for (const each of found) {
        assert.deepEqual(comparable(each), comparable(found[0]!), `a budget of ${maxRuns}`);
        assert.ok(each.runs <= maxRuns);
        if (maxRuns === whole.charged) continue;
        assert.deepEqual([each.stopped?.by, each.exact?.globalMinimum ?? false], ["budget", false], `a budget of ${maxRuns}`);
        const once = [...each.asked].filter(([ids, times]) => times === 1 && ids.split(",").length < 2 && ids !== "").length;
        if (each.exact != null && once > 0) inTheMiddle++;
        for (const { admissible, ruledOut } of each.exact?.lengths ?? []) assert.ok(ruledOut <= admissible);
      }
    }
    assert.ok(inTheMiddle > 0, "some budget has to end between the two replays of one trace");
  });

  test("because the time ran out between the two", async () => {
    const over = new AbortController();
    const { exact, stopped, asked } = await find((ids, before) => {
      if (ids.join() === "e4" && before === 0) over.abort();
      return usual(ids);
    }, { outOfTime: over.signal, concurrency: 1 });
    assert.deepEqual([stopped!.by, asked.get("e4"), exact!.globalMinimum], ["time", 1, false]);
    assert.ok(exact!.lengths!.at(-1)!.ruledOut < exact!.lengths!.at(-1)!.admissible);
  });
});

test("a shorter witness that only the exact search finds has every length below it ruled out, and no count of what lies above", async () => {
  // With e1 it takes e2 and e3 as well, and that is where the reduction ends.
  const fails = (ids: readonly string[]) => ids.length === 6 || (ids.includes("e1") ? has(ids, "e2", "e3") : ids.join() === "e4,e5");
  const show = (ids: readonly string[]) => shows(fails(ids) ? "reproduces" : "clean");
  for (const concurrency of everyConcurrency) {
    const { witness, exact, reductions, asked } = await find(show, { events: events(6), concurrency });
    assert.deepEqual([witness, exact!.globalMinimum, exact!.exhaustedThrough, reductions.at(-1)!.by], [["e4", "e5"], true, 1, "exact"]);
    assert.deepEqual(exact!.lengths, [{ events: 0, admissible: 1, ruledOut: 1 }, { events: 1, admissible: 6, ruledOut: 6 }]);
    // What was asked on the way is more than what is shorter, and used to be given as that number.
    assert.ok(exact!.evaluated > 7);
    for (const ids of ["", "e1", "e2", "e3", "e4", "e5", "e6", "e4,e5"]) assert.equal(asked.get(ids), 2, ids);
  }
  // And one that gave no answer below it takes the claim away again, although the witness is right.
  const { witness, exact } = await find((ids, before) => (ids.join() === "e6" && before === 1 ? shows("other-failure") : show(ids)), { events: events(6) });
  assert.deepEqual([witness, exact!.globalMinimum, exact!.unresolved], [["e4", "e5"], false, [["e6"]]]);
});

test("one replay is never enough, and more than a few are refused", async () => {
  for (const confirmRuns of [0, 1, 1.5, 6]) await assert.rejects(find(usual, { confirmRuns }), /confirmRuns must be 2 to 5/);
});

describe("the whole of a diagnosis", { concurrency: 2 }, () => {
  const trace = readTrace(tracePath("checkout"));
  const small = { ...trace, events: trace.events.filter(({ id }) => ["e03", "e05", "e06", "e09"].includes(id)) };
  const legacy = (options: object = {}): Promise<DiagnosisReport> => diagnosisOf("checkout", { trace: small, exact: true, confidence: "legacy", ...options });
  const strict = (options: object = {}): Promise<DiagnosisReport> => diagnosisOf("checkout", { trace: small, exact: true, ...options });

  test("a strict report says so, and one made as before has nothing new in it", async () => {
    const [now, then, plain] = await Promise.all([strict(), legacy(), diagnosisOf("checkout", { trace: small })]);
    assert.deepEqual([now.body.outcome, now.body.claim, now.body.settings.confidence], ["diagnosed", "global-minimum", "strict"]);
    assert.deepEqual(Object.keys(then.body.settings), ["confirmRuns", "maxRuns", "maxMs", "exact"]);
    assert.deepEqual(Object.keys(then.body.search!.exact!), ["exhaustedThrough", "evaluated", "inadmissible", "unresolved", "globalMinimum"]);
    // Without --exact nothing is claimed about shorter traces, so there is nothing to be strict about.
    assert.deepEqual(Object.keys(plain.body.settings), ["confirmRuns", "maxRuns", "maxMs", "exact"]);
    assert.match(formatDiagnosis(now), /each by 2 replays that agreed[^]*Confidence +strict: 2 agreeing replays behind every claim, each on a fork of its own\n +0 events +1 of 1 ruled out/);
    assert.match(formatDiagnosis(then), /each at least once/);
    assert.doesNotMatch(formatDiagnosis(then), /Confidence/);
  });

  test("its claim is counted again from its replays, each on a branch of its own", async () => {
    const report = await strict();
    const { shorter, answers, needed, unfounded } = recount(report);
    const possible = report.body.search!.exact!.lengths!.reduce((sum, { admissible }) => sum + admissible, 0);
    assert.deepEqual([needed, unfounded, shorter], [{ claim: 2, shorter: 2 }, [], { possible, ruledOut: possible, replays: 2 * possible }]);
    assert.equal(answers.branches, answers.replays);
    const spoiled = (change: (rows: any[]) => void): readonly string[] => {
      const changed = structuredClone(report) as any;
      change(changed.evidence.counterfactuals);
      return recount(changed).unfounded;
    };
    const of = (rows: any[], ...kept: string[]) => rows.filter((row) => row.kept.join() === kept.join() && ["baseline", "confirm", "reduce", "recheck", "exact"].includes(row.purpose));
    assert.deepEqual(spoiled((rows) => (of(rows, "e05")[1].fingerprint = "another")), ["no shorter trace gives the failure"]);
    assert.deepEqual(spoiled((rows) => (of(rows, "e05")[1].verdict = "inconclusive")), ["no shorter trace gives the failure"]);
    assert.deepEqual(spoiled((rows) => (of(rows, "e05")[1].branch.id = of(rows, "e05")[0].branch.id)), ["every replay with an answer had a branch of its own", "no shorter trace gives the failure"], "one branch twice is one replay heard twice");
    assert.deepEqual(spoiled((rows) => (of(rows, "e05")[1].startedAsCaptured = false)), ["no shorter trace gives the failure"]);
    assert.deepEqual(spoiled((rows) => (of(rows)[0].branch.id = null)), ["every replay with an answer had a branch of its own", "the captured state alone is clean", "no shorter trace gives the failure"]);
    assert.match(spoiled((rows) => of(rows, "e03", "e06", "e09").slice(1).forEach((row) => (row.verdict = "inconclusive"))).join(), /the witness gives the failure/);
    assert.match(spoiled((rows) => of(rows, "e03", "e06").forEach((row) => (row.verdict = "reproduces"))).join(), /without e09 there is no failure/);
  });

  test("the page counts the same, and does not take one replay for two", async () => {
    const report = await strict();
    assert.deepEqual([model.read(JSON.stringify(report)).intact, model.recount(report).none, model.recount(report).least], [true, true, 2]);
    const spoiled = structuredClone(report) as any;
    const twice = spoiled.evidence.counterfactuals.filter((row: any) => row.kept.join() === "e05" && ["reduce", "exact"].includes(row.purpose));
    assert.equal(twice.length, 2);
    twice[1].branch.id = twice[0].branch.id;
    assert.deepEqual([model.recount(spoiled).none, model.recount(spoiled).needed], [false, true]);
    const page = openPage();
    page.take([{ name: "strict.json", source: JSON.stringify(report) }]);
    assert.match(page.text(), /How sure each length is.*All ruled out.*It is no probability/);
    const before = openPage();
    before.take([{ name: "legacy.json", source: JSON.stringify(await legacy()) }]);
    assert.match(before.text(), /from before shorter traces were confirmed: one replay each was enough/);
    for (const [change, why] of [
      [(body: any) => body.search.exact.lengths.pop(), /did not rule out every shorter length/],
      [(body: any) => (body.search.exact.lengths[1].ruledOut -= 1), /did not rule out every shorter length/],
      [(body: any) => delete body.search.exact.lengths, /did not rule out every shorter length/],
      [(body: any) => (body.settings.confirmRuns = 1), /fewer than 2 agreeing replays/],
    ] as const) {
      const changed = structuredClone(report) as any;
      change(changed.body);
      const refused = openPage();
      refused.take([{ name: "changed.json", source: JSON.stringify(sealDiagnosis(changed.run, changed.body, changed.evidence)) }]);
      assert.match(refused.problems.textContent, why);
    }
  });

  /** A lab in which one shorter trace gives another answer every second time: the application did something that no event asked for. */
  function moody(): Lab {
    const lab = inProcess();
    let times = 0;
    return new Proxy(lab, {
      get(target, name) {
        if (name === "send") return async (branch: never, job: { events: readonly TraceEvent[] }, ms: number) => {
          const ran = await target.send(branch, job as never, ms);
          if (job.events.map(({ id }) => id).join() !== "e05" || ++times % 2 === 1) return ran;
          const [head, nonce, ...answer] = ran.stdout.split(" ");
          const said = JSON.parse(answer.join(" "));
          said.steps[0].notes = ["something else happened"];
          return { ...ran, stdout: `${head} ${nonce} ${JSON.stringify(said)}\n` };
        };
        const value = Reflect.get(target, name);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  test("a shorter trace that disagrees with itself makes an exact diagnosis inconclusive, and what does hold is still said", async () => {
    const [then, now] = await Promise.all([legacy({ lab: moody() }), strict({ lab: moody() })]);
    assert.deepEqual([then.body.outcome, then.body.claim], ["diagnosed", "global-minimum"], "as it was up to version 6");
    assert.deepEqual([now.body.outcome, now.body.claim, now.body.cleanedUp], ["inconclusive", "1-minimal", true]);
    assert.deepEqual(now.body.problems, ["whether a shorter trace gives the failure is not known: 1 of them gave no answer to rely on"]);
    assert.ok(now.body.interventions.length > 0);
    assert.deepEqual(recount(now).unfounded, []);
    assert.match(formatDiagnosis(now), /NO ANSWER +only e05: not deterministic[^]*Outcome +INCONCLUSIVE/);
    const page = openPage();
    page.take([{ name: "open.json", source: JSON.stringify(now) }]);
    assert.match(page.text(), /Whether some other, shorter part of the recording gives it is not known.*Open.*No answer, so nothing is claimed about shorter traces/);
  });

  test("two replays on one and the same branch confirm nothing", async () => {
    const lab = inProcess();
    let forks = 0;
    const same = new Proxy(lab, {
      get(target, name) {
        if (name === "fork") return async (point: never, called: string) => ({ ...(await target.fork(point, called)), id: ++forks > 3 ? "the-same-machine" : `fork-${forks}` });
        const value = Reflect.get(target, name);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { body } = await diagnose({ lab: same, incident: incidentOf("checkout"), trace: small, emit: () => {}, concurrency: 1, maxRuns: 200, maxMs: 30_000, execTimeoutMs: 20_000, exact: true });
    assert.deepEqual([body.outcome, body.claim], ["inconclusive", "none"]);
    assert.match(body.problems.join(), /used before, and not one of its own/);
  });

  test("a public copy has numbers in place of names, by which the same count can be made", async () => {
    // With processes, as they have names of the kind that a real run has.
    const report = await strict({ lab: new MockLab() });
    const { replays, settings, search: shown } = publicationOf(report);
    assert.deepEqual([settings.confidence, shown!.exact!.lengths], ["strict", report.body.search!.exact!.lengths]);
    const all = report.body.trace.events.map(({ id }) => id);
    const kept = ({ removed }: { removed: readonly string[] }) => all.filter((id) => !removed.includes(id)).join();
    const same = replays.filter((each) => kept(each) === "e05" && ["reduce", "exact"].includes(each.purpose));
    assert.equal(same.length, 2);
    assert.equal(new Set(same.map(({ branch }) => branch)).size, 2);
    assert.equal(new Set(same.map(({ observation }) => observation)).size, 1);
    const text = JSON.stringify(replays);
    for (const row of report.evidence.counterfactuals) for (const name of [row.branch.id, row.instance, row.fingerprint]) if (name !== null) assert.ok(!text.includes(name));
    assert.ok(publicationOf(await legacy({ lab: new MockLab() })).replays.every((each) => !("branch" in each) && !("observation" in each)));
  });
});
