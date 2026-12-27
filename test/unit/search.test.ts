// The search alone: no application, no machine. What a replay "shows" is a function made up by each test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { search, type Attempt, type SearchOptions, type Verdict } from "../../src/causal/search.ts";
import { Dependencies, parseTrace, type TraceEvent } from "../../src/causal/trace.ts";
import { UsageError } from "../../src/core/usage-error.ts";

const event = (id: string, deps: string[] = []): TraceEvent => ({ id, action: "x", deps, args: {} });
const events = (count: number, deps: Record<string, string[]> = {}) =>
  Array.from({ length: count }, (_, index) => event(`e${index + 1}`, deps[`e${index + 1}`]));
const shows = (verdict: Verdict, reason: string | null = null): Attempt => ({ verdict, fingerprint: verdict === "inconclusive" ? null : verdict, reason });
const has = (ids: readonly string[], ...wanted: string[]) => wanted.every((id) => ids.includes(id));

async function find(trace: TraceEvent[], show: (ids: readonly string[]) => Verdict | Attempt | Promise<Attempt>, options: Partial<SearchOptions> = {}) {
  const asked: string[] = [];
  let now = 0;
  let most = 0;
  const result = await search({
    events: trace,
    concurrency: 2,
    maxRuns: 10_000,
    maxMs: 30_000,
    ...options,
    evaluate: async (ids) => {
      asked.push(ids.join());
      most = Math.max(most, ++now);
      await new Promise(setImmediate);
      now--;
      const shown = await show(ids);
      return typeof shown === "string" ? shows(shown) : shown;
    },
  });
  return { ...result, asked, most };
}

/** Every subset, by brute force and by other code than the one under test. */
function shortest(trace: TraceEvent[], fails: (ids: string[]) => boolean): number {
  let best = Infinity;
  for (let mask = 0; mask < 2 ** trace.length; mask++) {
    const chosen = trace.filter((_, index) => mask & (1 << index));
    const ids = chosen.map(({ id }) => id);
    if (chosen.every(({ deps }) => has(ids, ...deps)) && fails(ids)) best = Math.min(best, ids.length);
  }
  return best;
}

function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * below);
  };
}

test("a trace shrinks to the events that matter, in their order", async () => {
  const { witness, oneMinimal, confirmed, reductions } = await find(events(16), (ids) => (has(ids, "e3", "e8", "e13") ? "reproduces" : "clean"));
  assert.equal(confirmed, true);
  assert.deepEqual(witness, ["e3", "e8", "e13"]);
  assert.equal(oneMinimal.proven, true);
  assert.deepEqual(oneMinimal.deletions.map(({ event: id, verdict, runs }) => [id, verdict, runs]), [["e3", "clean", 2], ["e8", "clean", 2], ["e13", "clean", 2]]);
  assert.ok(reductions.length > 0 && reductions.every(({ from, to }) => to.length < from));
});

test("nothing that its dependencies rule out is ever replayed, and removing an event removes what needed it", async () => {
  const trace = events(8, { e4: ["e2"], e6: ["e4"], e8: ["e1"] });
  const { asked, witness, oneMinimal } = await find(trace, (ids) => (has(ids, "e6", "e7") ? "reproduces" : "clean"));
  const dependencies = new Dependencies(trace);
  assert.ok(asked.every((ids) => dependencies.admits(ids === "" ? [] : ids.split(",").map((id) => Number(id.slice(1)) - 1))));
  assert.deepEqual(witness, ["e2", "e4", "e6", "e7"]);
  assert.deepEqual(oneMinimal.deletions.map(({ removed }) => removed), [["e2", "e4", "e6"], ["e4", "e6"], ["e6"], ["e7"]]);
  assert.equal(oneMinimal.proven, true);
});

test("on random traces with random dependencies, claims hold against brute force, at any concurrency", async () => {
  let shorterByExact = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const pick = random(seed);
    const size = 5 + pick(5);
    const trace = Array.from({ length: size }, (_, index) => event(`e${index + 1}`, index > 0 && pick(3) === 0 ? [`e${1 + pick(index)}`] : []));
    const dependencies = new Dependencies(trace);
    // Not monotonic: some events hide the failure, unless yet another one is there. Several causes are possible.
    const causes = Array.from({ length: 1 + pick(2) }, () => Array.from({ length: 1 + pick(3) }, () => `e${1 + pick(size)}`));
    const [hider, unhider] = [`e${1 + pick(size)}`, `e${1 + pick(size)}`];
    const fails = (ids: readonly string[]) =>
      ids.length === size || (causes.some((cause) => has(ids, ...cause)) && (!ids.includes(hider) || ids.includes(unhider)));
    const found = await Promise.all([1, 2, 4].map((concurrency) => find(trace, (ids) => (fails(ids) ? "reproduces" : "clean"), { concurrency, exact: true })));
    const plain = await find(trace, (ids) => (fails(ids) ? "reproduces" : "clean"));
    const best = shortest(trace, fails);
    const what = `seed ${seed}`;
    for (const { witness, exact, oneMinimal } of found) {
      assert.deepEqual(witness, found[0]!.witness, what);
      assert.equal(witness!.length, best, what);
      assert.ok(fails(witness!) && oneMinimal.proven && exact!.globalMinimum, what);
    }
    assert.ok(plain.oneMinimal.proven && fails(plain.witness!), what);
    assert.equal(plain.exact, null);
    const selection = plain.witness!.map((id) => Number(id.slice(1)) - 1);
    for (const index of selection) assert.ok(!fails(dependencies.without(selection, [index]).map((each) => trace[each]!.id)), what);
    if (best < plain.witness!.length) shorterByExact++;
  }
  // Otherwise the exact search would have nothing to show for itself in this test.
  assert.ok(shorterByExact > 0);
});

test("1-minimal is not called the shortest: another, shorter cause is found only by the exact search", async () => {
  // Without e1, the failure needs e5 alone. With it, it takes e2 and e3 as well, which is where the reduction ends up.
  const fails = (ids: readonly string[]) => (ids.includes("e1") ? has(ids, "e2", "e3") : ids.join() === "e4,e5") || ids.length === 6;
  const show = (ids: readonly string[]) => (fails(ids) ? "reproduces" : "clean");
  const plain = await find(events(6), show);
  assert.deepEqual([plain.witness, plain.oneMinimal.proven, plain.exact], [["e1", "e2", "e3"], true, null]);
  const { witness, exact, reductions } = await find(events(6), show, { exact: true });
  assert.deepEqual(witness, ["e4", "e5"]);
  assert.equal(exact!.globalMinimum, true);
  assert.equal(exact!.exhaustedThrough, 1);
  assert.equal(reductions.at(-1)!.by, "exact");
});

test("answers are remembered, and only claims are paid for twice", async () => {
  const claims = ["", "e1,e2,e3,e4,e5,e6,e7,e8,e9,e10", "e2", "e2,e9", "e9"];
  // That nothing shorter gives the failure is a claim about each shorter trace. Up to version 6 it was paid for once.
  for (const [confidence, paidTwice] of [["legacy", claims], ["strict", [...claims, "e1", "e3", "e4", "e5", "e6", "e7", "e8", "e10"]]] as const) {
    const { asked, remembered, runs } = await find(events(10), (ids) => (has(ids, "e2", "e9") ? "reproduces" : "clean"), { exact: true, confidence });
    const times = new Map<string, number>();
    for (const ids of asked) times.set(ids, (times.get(ids) ?? 0) + 1);
    assert.ok(remembered > 0);
    assert.equal(runs, asked.length);
    assert.ok([...times.values()].every((count) => count <= 2));
    const twice = [...times].filter(([, count]) => count === 2).map(([ids]) => ids);
    assert.deepEqual(twice.sort(), [...paidTwice].sort(), confidence);
  }
});

test("no more replays at once than asked for, and never more than four", async () => {
  for (const concurrency of [1, 3, 4]) {
    assert.equal((await find(events(12), (ids) => (has(ids, "e5", "e6") ? "reproduces" : "clean"), { concurrency, exact: true })).most, concurrency);
  }
  for (const concurrency of [0, 5, 1.5]) await assert.rejects(find(events(3), () => "clean", { concurrency }), RangeError);
});

test("a trace that does not give the declared failure, or gives another one, is not diagnosed", async () => {
  for (const [verdict, reason] of [["clean", /full trace is "clean"/], ["other-failure", /full trace is "other-failure"/], ["invalid", /full trace is "invalid"/]] as const) {
    const { confirmed, witness, problem, oneMinimal } = await find(events(4), (ids) => (ids.length === 0 ? "clean" : verdict));
    assert.deepEqual([confirmed, witness, oneMinimal.proven], [false, null, false]);
    assert.match(problem!, reason);
  }
  const before = await find(events(4), () => "reproduces");
  assert.equal(before.confirmed, false);
  assert.match(before.problem!, /captured state alone.*not clean/);
});

test("another failure on the way is neither the failure nor clean", async () => {
  const show = (ids: readonly string[]) => (has(ids, "e1", "e4") ? "reproduces" : ids.includes("e4") ? "other-failure" : "clean");
  const { witness, oneMinimal } = await find(events(6), show);
  assert.deepEqual(witness, ["e1", "e4"]);
  assert.deepEqual(oneMinimal.deletions.map(({ verdict }) => verdict), ["other-failure", "clean"]);
  assert.equal(oneMinimal.proven, true);
});

test("replays that disagree are never a proof", async (t) => {
  await t.test("on the full trace", async () => {
    let flips = 0;
    const { confirmed, problem } = await find(events(4), (ids) => (ids.length === 4 && flips++ % 2 === 0 ? "reproduces" : "clean"));
    assert.equal(confirmed, false);
    assert.match(problem!, /not deterministic.*"reproduces" and "clean"/);
  });
  await t.test("with the same verdict and different observations", async () => {
    let count = 0;
    const { confirmed, problem } = await find(events(4), (ids) => ({ ...shows(ids.length === 4 ? "reproduces" : "clean"), fingerprint: ids.length === 4 ? `${count++}` : "same" }));
    assert.equal(confirmed, false);
    assert.match(problem!, /different observations/);
  });
  await t.test("on a deletion that a claim rests on", async () => {
    let flips = 0;
    const show = (ids: readonly string[]) => (has(ids, "e1", "e2") ? "reproduces" : ids.join() === "e1" && flips++ > 0 ? "other-failure" : "clean");
    const { witness, oneMinimal, exact } = await find(events(4), show, { exact: true });
    assert.deepEqual(witness, ["e1", "e2"]);
    assert.equal(oneMinimal.proven, false);
    assert.match(oneMinimal.missing.join(), /without e2: not deterministic/);
    assert.equal(exact!.globalMinimum, false);
  });
});

test("a failed replay is tried again, and one that keeps failing leaves the claim open", async (t) => {
  const cause = (ids: readonly string[]) => (has(ids, "e1", "e3") ? "reproduces" : "clean");
  await t.test("once", async () => {
    const failed = new Set<string>();
    const { witness, oneMinimal } = await find(events(5), (ids) => {
      if (failed.has(ids.join())) return cause(ids);
      failed.add(ids.join());
      throw new Error("the branch did not start");
    });
    assert.deepEqual([witness, oneMinimal.proven], [["e1", "e3"], true]);
  });
  await t.test("always, for one deletion", async () => {
    const { witness, oneMinimal, exact } = await find(
      events(5),
      (ids) => (ids.join() === "e1" ? Promise.reject(new Error("the branch did not start")) : cause(ids)),
      { exact: true },
    );
    assert.deepEqual(witness, ["e1", "e3"]);
    assert.equal(oneMinimal.proven, false);
    assert.deepEqual(oneMinimal.missing, ["without e3: the branch did not start"]);
    assert.deepEqual([exact!.globalMinimum, exact!.exhaustedThrough, exact!.unresolved], [false, 0, [["e1"]]]);
  });
  await t.test("always, for one shorter trace that is no deletion", async () => {
    const { oneMinimal, exact } = await find(events(5), (ids) => (ids.join() === "e4" ? Promise.reject(new Error("no room")) : cause(ids)), { exact: true });
    assert.equal(oneMinimal.proven, true);
    assert.deepEqual([exact!.globalMinimum, exact!.exhaustedThrough], [false, 0]);
  });
  await t.test("on a repeat, so that fewer replays agree than the claim needs", async () => {
    let asked = 0;
    const { oneMinimal } = await find(events(3), (ids) => (ids.join() === "e1" && ++asked > 1 ? Promise.reject(new Error("no room")) : cause(ids)));
    assert.match(oneMinimal.missing.join(), /without e3: only 1 of 2 replays gave an answer: no room/);
  });
});

test("a schedule that turns out impossible when replayed is not a reproduction, and not clean either", async () => {
  // e4 needs e2, and nobody declared it.
  const show = (ids: readonly string[]) => (ids.includes("e4") && !ids.includes("e2") ? shows("invalid", "e4 had nothing to act on") : has(ids, "e2", "e4") ? "reproduces" : "clean");
  const { witness, oneMinimal } = await find(events(5), show);
  assert.deepEqual(witness, ["e2", "e4"]);
  assert.deepEqual(oneMinimal.deletions.map(({ verdict, reason }) => [verdict, reason]), [["invalid", "e4 had nothing to act on"], ["clean", null]]);
  assert.equal(oneMinimal.proven, true);
});

test("a budget that runs out ends the search with what it has, and no claim", async () => {
  const show = (ids: readonly string[]) => (has(ids, "e3", "e8", "e13") ? "reproduces" : "clean");
  for (const maxRuns of [1, 3, 5, 9, 14, 20]) {
    const { runs, stopped, witness, oneMinimal } = await find(events(16), show, { maxRuns });
    assert.ok(runs <= maxRuns);
    assert.equal(stopped!.by, "budget");
    assert.equal(oneMinimal.proven, false);
    assert.ok(oneMinimal.missing.length > 0);
    // Whatever it has is something it saw fail.
    assert.ok(witness === null || show(witness) === "reproduces");
  }
  const exact = await find(events(16), show, { exact: true, maxRuns: 100 });
  assert.equal(exact.stopped!.by, "budget");
  assert.deepEqual([exact.oneMinimal.proven, exact.exact!.globalMinimum, exact.exact!.exhaustedThrough], [true, false, 1]);
});

/** All that a report concludes from a search. How many replays it took is no part of that. */
const conclusions = ({ runs: _runs, charged: _charged, remembered: _remembered, asked: _asked, most: _most, ...rest }: Awaited<ReturnType<typeof find>>) => rest;

test("whatever the budget, the same is found at any concurrency, and never with more replays than it allows", async () => {
  const cases: [string, TraceEvent[], (ids: readonly string[]) => Verdict | Attempt][] = [
    ["one cause", events(9), (ids) => (has(ids, "e3", "e8") ? "reproduces" : "clean")],
    ["two causes, and one of them hidden", events(8), (ids) => (ids.length === 8 || (ids.includes("e1") ? has(ids, "e2", "e3") : has(ids, "e4", "e5")) ? "reproduces" : "clean")],
    ["dependencies", events(9, { e4: ["e2"], e6: ["e4"], e8: ["e1"] }), (ids) => (has(ids, "e6", "e7") ? "reproduces" : ids.includes("e8") ? "other-failure" : "clean")],
    // Each time, so that it says something about the application and is tried again to no use.
    ["an application that throws", events(8), (ids) => (has(ids, "e2", "e7") ? "reproduces" : ids.includes("e5") && !ids.includes("e2") ? shows("inconclusive", "the application threw") : "clean")],
  ];
  for (const [what, trace, show] of cases) {
    for (const exact of [false, true]) {
      const whole = await find(trace, show, { exact, concurrency: 4 });
      assert.equal(whole.stopped, null);
      let stoppedAt = 0;
      for (let maxRuns = 1; maxRuns <= whole.charged + 1; maxRuns++) {
        const found = await Promise.all([1, 2, 3, 4].map((concurrency) => find(trace, show, { exact, concurrency, maxRuns })));
        for (const [index, each] of found.entries()) {
          const where = `${what}, exact ${exact}, budget ${maxRuns}, ${index + 1} at once`;
          assert.deepEqual(conclusions(each), conclusions(found[0]!), where);
          assert.equal(each.charged, found[0]!.charged, where);
          assert.ok(each.runs <= each.charged && each.charged <= maxRuns && each.asked.length === each.runs && each.most <= index + 1, where);
        }
        if (found[0]!.stopped !== null) stoppedAt = maxRuns;
        // With enough for all of it, nothing is found that a search without a limit would not find.
        else assert.deepEqual(conclusions(found[0]!), conclusions(whole), what);
      }
      assert.ok(stoppedAt > 4 && stoppedAt < whole.charged, `${what}: ${stoppedAt} of ${whole.charged}`);
    }
  }
});

test("with four at once every replay that is paid for is made, and with one at once only those that are looked at", async () => {
  const show = (ids: readonly string[]) => (has(ids, "e3", "e8", "e13") ? "reproduces" : "clean");
  const [one, four] = [await find(events(16), show, { concurrency: 1 }), await find(events(16), show, { concurrency: 4 })];
  assert.equal(four.runs, four.charged);
  assert.equal(one.charged, four.charged);
  assert.ok(one.runs < one.charged);
});

test("cancelling and running out of time end the search, wait for what is running, and claim nothing", async (t) => {
  const show = (ids: readonly string[]) => (has(ids, "e3", "e8") ? "reproduces" : "clean");
  await t.test("cancelled", async () => {
    const stop = new AbortController();
    let running = 0;
    const result = await search({
      events: events(12),
      concurrency: 3,
      maxRuns: 1000,
      maxMs: 30_000,
      signal: stop.signal,
      evaluate: async (ids, { signal }) => {
        running++;
        if (ids.length === 6) stop.abort(new Error("the run was stopped"));
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
        signal.throwIfAborted();
        return shows(show(ids) as Verdict);
      },
    });
    assert.deepEqual(result.stopped, { by: "cancelled", why: "the run was stopped" });
    assert.deepEqual([running, result.confirmed, result.oneMinimal.proven], [0, true, false]);
  });
  await t.test("out of time", async () => {
    let asked = 0;
    const { stopped, oneMinimal } = await find(events(12), async (ids) => {
      asked++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return shows(show(ids) as Verdict);
    }, { maxMs: 100 });
    assert.equal(stopped!.by, "time");
    assert.equal(oneMinimal.proven, false);
    // Each takes at least 20 ms, so no more than these can have been begun, one after the other or four at once.
    assert.ok(asked <= 4 * (100 / 20 + 1), `${asked} were begun`);
  });
});

test("a trace of one event, and one that needs all of its events, are 1-minimal as they are", async () => {
  const one = await find(events(1), (ids) => (ids.length === 1 ? "reproduces" : "clean"), { exact: true });
  assert.deepEqual([one.witness, one.oneMinimal.proven, one.exact!.globalMinimum], [["e1"], true, true]);
  const all = await find(events(5), (ids) => (ids.length === 5 ? "reproduces" : "clean"), { exact: true });
  assert.deepEqual([all.witness!.length, all.oneMinimal.proven, all.exact!.globalMinimum, all.exact!.evaluated], [5, true, true, 31]);
});

test("a trace is read strictly", () => {
  const good = { schema: "rewind.trace/1", incident: "i", title: "t", seed: 1, failure: { invariant: "v", subject: "s", found: 2 }, events: [{ id: "a", action: "x" }, { id: "b", action: "y", deps: ["a", "a"], args: { n: 1 } }] };
  const { events: read } = parseTrace(good);
  assert.deepEqual(read, [{ id: "a", action: "x", deps: [], args: {} }, { id: "b", action: "y", deps: ["a"], args: { n: 1 } }]);
  for (const [change, reason] of [
    [{ schema: "other" }, /schema/],
    [{ failure: undefined }, /declares no failure/],
    [{ failure: { invariant: "v", subject: "s", found: -1 } }, /whole number/],
    [{ seed: 0.5 }, /seed/],
    [{ events: [] }, /has 0 events/],
    [{ events: [{ id: "a", action: "x" }, { id: "a", action: "x" }] }, /two events have the id a/],
    [{ events: [{ id: "a b", action: "x" }] }, /no usable event id/],
    [{ events: [{ id: "a", action: "x", deps: ["b"] }, { id: "b", action: "x" }] }, /a depends on "b", which is no earlier event/],
    [{ events: [{ id: "a", action: "x", deps: ["a"] }] }, /no earlier event/],
    [{ events: [{ id: "a", action: "x", args: { deep: {} } }] }, /args of a/],
  ] as const) {
    assert.throws(() => parseTrace({ ...good, ...change }), (error) => error instanceof UsageError && reason.test(error.message));
  }
});
