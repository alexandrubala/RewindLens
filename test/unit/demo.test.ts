// The public demo: what may get out of a private report, and what the page answers. The reports here come from replays in
// this process and from the vendor's SIMULATED cluster. Where the projection asks for a live run, the tests make one up on
// the spot, in memory: no cluster was involved, and none of it is kept.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import vm from "node:vm";
import { project, projectBenchmark, projectIncident, projectSmoke, Refused, type Projection, type PublicIncident, type Sources } from "../../scripts/demo/projection.ts";
import { asFile, assertPublic, LINKS, privateValues, projectionIn, render } from "../../scripts/demo/publish.ts";
import { benchmark } from "../../src/benchmark/benchmark.ts";
import { sealBenchmark } from "../../src/benchmark/report.ts";
import { compare, summarize } from "../../src/benchmark/summary.ts";
import { sealDiagnosis, type DiagnosisReport } from "../../src/causal/report.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { sealSmoke, type SmokeEvidence } from "../../src/live/smoke.ts";
import { ROOT } from "../support/index.ts";
import { diagnosisOf, inProcess, scriptOf } from "../support/page.ts";
import { simulatedCluster, smokeOn } from "../support/simulated-cluster.ts";

type Any = any;
const copy = (value: unknown): Any => structuredClone(value);
const TEMPLATE = readFileSync(join(ROOT, "scripts/demo/page.html"), "utf8");
const DOCS = join(ROOT, "docs");
const PAGE = readFileSync(join(DOCS, "index.html"), "utf8");
const PUBLISHED = JSON.parse(readFileSync(join(DOCS, "projection.json"), "utf8")) as Projection;
/** The page's own lookups, taken out of the published file. */
const model = vm.runInThisContext(`(() => {${scriptOf("model", PAGE)}\nreturn DemoModel; })`)() as Any;

const ADDRESS = "5ec4e7".padEnd(64, "ab");
const PLANTED = { machine: "mch_0badc0de0badc0de", disk: "dsk_0badc0de0badc0de", instance: "0badc0de-0bad-4bad-8bad-0badc0de0bad" };
const VIRTAX = { kind: "virtax", label: "Virtax cluster", live: true, capturesMemory: true } as const;
const runOf = (id: string, smoke: SmokeEvidence) => ({
  id, startedAt: "2026-01-01T00:00:00.000Z", durationMs: 1234.5, maxParallel: 2, node: "v22.0.0", platform: "test",
  live: { build: smoke.body.cluster.build, apiSha256: ADDRESS, memoryProof: { runId: smoke.body.run.id, digest: smoke.digest, finishedAt: smoke.body.run.finishedAt } },
});
/** As if it had been made on a cluster, with the kind of values in it that must never get out. */
function madeUpLive(report: DiagnosisReport, smoke: SmokeEvidence, change: (report: Any) => void = () => {}): DiagnosisReport {
  const made = copy(report);
  Object.assign(made.body, { provider: VIRTAX, forks: "memory" });
  made.run = runOf("20260101T000000Z-0000000a", smoke);
  made.evidence.sourceInstance = PLANTED.instance;
  for (const row of made.evidence.counterfactuals) Object.assign(row, { branch: { ...row.branch, id: PLANTED.machine, disk: PLANTED.disk }, instance: PLANTED.instance, cleanup: { removed: [PLANTED.machine, PLANTED.disk], left: [] } });
  change(made);
  return JSON.parse(JSON.stringify(sealDiagnosis(made.run, made.body, made.evidence)));
}

let mocks: { checkout: DiagnosisReport; inventory: DiagnosisReport };
let sources: Sources;
let simulated: SmokeEvidence;
/** A hook has no context that could close the simulated cluster, so its cleanup is kept for the end. */
const cleanups: (() => unknown)[] = [];
const prepare = async () => {
  const t = { after: (cleanup: () => unknown) => void cleanups.push(cleanup) } as unknown as TestContext;
  const [checkout, inventory, { body }] = await Promise.all([diagnosisOf("checkout", { exact: true }), diagnosisOf("inventory"), smokeOn(await simulatedCluster(t), { runId: "20260101T000000Z-0000000b" })]);
  mocks = { checkout, inventory };
  simulated = sealSmoke(body);
  const smoke = JSON.parse(JSON.stringify(sealSmoke({ ...body, client: { ...body.client, apiSha256: ADDRESS }, cluster: { build: "made-up-build", live: true } }))) as SmokeEvidence;
  const measured = await benchmark({
    source: { info: checkout.body.provider, forks: "rebuilt", open: inProcess }, incident: incidentOf("payouts"), trace: readTrace(tracePath("payouts")),
    workloads: [500], pairs: 5, parallel: 2, maxMs: 60_000, execTimeoutMs: 20_000, emit: () => {},
  });
  const made = copy(measured);
  Object.assign(made.body, { provider: VIRTAX, forks: "memory" });
  for (const sample of made.evidence.samples) sample.operations = [{ operation: "image-disk", ms: 1 }];
  Object.assign(made.evidence, { summary: summarize(made.evidence.samples), comparison: compare(made.evidence.samples, made.body) });
  sources = {
    checkout: madeUpLive(checkout, smoke), inventory: madeUpLive(inventory, smoke), smoke, benchmarkSmoke: smoke,
    benchmark: JSON.parse(JSON.stringify(sealBenchmark(runOf("20260101T000000Z-0000000c", smoke), made.body, made.evidence))),
  };
};

describe("what gets out of a report", () => {
  before(prepare);
  after(async () => {
    for (const cleanup of cleanups) await cleanup();
  });
  const refuses = (work: () => unknown, why: RegExp) => assert.throws(work, (error) => error instanceof Refused && why.test(error.message));
  const checkout = (change: (report: Any) => void) => () => projectIncident("checkout", madeUpLive(mocks.checkout, sources.smoke, change), sources.smoke);

  test("the reductions, claims and counts are those of the search, and the same every time", () => {
    const projection = project(sources);
    const [lamp, consoles] = projection.incidents as [PublicIncident, PublicIncident];
    assert.deepEqual([lamp.events.length, lamp.witness, lamp.claim, lamp.shorter], [13, ["e03", "e06", "e09"], "global-minimum", { possible: 40, replayed: 40, failed: 0 }]);
    assert.deepEqual([consoles.events.length, consoles.witness, consoles.claim, consoles.shorter.possible], [12, ["i03", "i05", "i07", "i09"], "1-minimal", 243]);
    assert.ok(consoles.shorter.replayed < consoles.shorter.possible && consoles.shorter.failed === 0);
    for (const { events, reductions, witness, replays, answers } of projection.incidents) {
      const sizes = [events.length, ...reductions.map((ids) => ids.length)];
      assert.ok(sizes.every((size, index) => index === 0 || size < sizes[index - 1]!), sizes.join(" "));
      assert.deepEqual(reductions.at(-1), witness);
      assert.equal(Object.values(replays.byPurpose).reduce((sum, each) => sum + each, 0), replays.total);
      const { baseline, confirm, reduce, recheck, exact } = replays.byPurpose as Record<string, number>;
      assert.equal(answers.reduce((sum, each) => sum + each.replays, 0), baseline! + confirm! + reduce! + recheck! + exact!);
    }
    assert.equal(asFile(project(copy(sources))), asFile(projection));
  });

  test("replays of a fresh start or a repaired program are no answer for the captured moment", () => {
    const witness = projectIncident("checkout", sources.checkout, sources.smoke).answers.find(({ kept }) => kept.join(" ") === "e03 e06 e09")!;
    const same = sources.checkout.evidence.counterfactuals.filter(({ kept }) => kept.join(" ") === "e03 e06 e09");
    assert.ok(new Set(same.map(({ verdict }) => verdict)).size > 1, "the report has other answers for the same events, from other beginnings");
    assert.equal(witness.verdict, "reproduces");
    assert.ok(witness.replays < same.length);
    refuses(checkout(({ evidence }) => (evidence.counterfactuals.find(({ purpose }: Any) => purpose === "reduce").startedAsCaptured = false)), /did not start from the captured moment/);
  });

  test("nothing private gets out, and nothing that has no name here", () => {
    const smuggled = madeUpLive(mocks.checkout, sources.smoke, (report) => {
      report.body.note = "smuggled"; report.run.host = "smuggled"; report.body.interventions[0].log = "smuggled"; report.evidence.counterfactuals[0].stdout = "smuggled";
    });
    const theirs = { ...sources, checkout: smuggled };
    const projection = project(theirs);
    const text = asFile(projection);
    for (const secret of [ADDRESS, ADDRESS.slice(0, 12), ...Object.values(PLANTED), "smuggled", "made-up-build", "v22.0.0"]) assert.ok(!text.includes(secret), "a private value got out");
    const secrets = privateValues(Object.values(theirs));
    assert.ok([ADDRESS, ...Object.values(PLANTED)].every((each) => secrets.has(each)));
    assertPublic("the test", text, projection, theirs);
  });

  test("MOCK, a simulated cluster and a changed file are refused", () => {
    refuses(() => projectIncident("checkout", mocks.checkout, sources.smoke), /MOCK is never shown here as a live run/);
    refuses(() => projectSmoke(simulated), /not made on a live cluster/);
    const changed = copy(sources.checkout);
    changed.body.claim = "1-minimal";
    refuses(() => projectIncident("checkout", changed, sources.smoke), /changed after it was written/);
    const timed = copy(sources.checkout);
    timed.run.durationMs = 1;
    refuses(() => projectIncident("checkout", timed, sources.smoke), /changed after it was written/);
    const smoke = copy(sources.smoke);
    smoke.body.checks[0].pass = false;
    refuses(() => projectSmoke(smoke), /changed after it was written/);
    refuses(() => projectSmoke(sealSmoke(smoke.body)), /did not pass/);
    const faster = copy(sources.benchmark);
    faster.evidence.comparison.workloads[0].restartOverFork = 100;
    refuses(() => projectBenchmark(faster, sources.smoke), /changed after it was written/);
    refuses(() => projectBenchmark(sealBenchmark(faster.run, faster.body, faster.evidence), sources.smoke), /do not follow from its samples/);
    refuses(() => projectIncident("inventory", sources.checkout, sources.smoke), /no diagnosis of that incident/);
  });

  test("a claim that the replays do not show is refused, however well the file is sealed", () => {
    const pair = ({ purpose, kept }: Any) => purpose === "exact" && kept.length === 2;
    refuses(checkout(({ evidence }) => evidence.counterfactuals.splice(evidence.counterfactuals.findIndex(pair), 1)), /smallest witness that its replays do not show/);
    refuses(checkout(({ evidence }) => (evidence.counterfactuals.find(pair).verdict = "reproduces")), /smallest witness that its replays do not show/);
    refuses(checkout(({ evidence }) => (evidence.counterfactuals = evidence.counterfactuals.filter(({ kept }: Any) => kept.join(" ") !== "e03 e06"))), /no replay for a deletion/);
    refuses(checkout(({ body }) => (body.interventions[1].verdict = "fixes")), /does not follow from its tests/);
    refuses(checkout(({ body }) => (body.problems = ["something"])), /did not reach a diagnosis/);
    refuses(checkout(({ evidence }) => evidence.cleanup.left.push({ id: "x", why: "y" })), /left something on the cluster/);
    refuses(checkout(({ body }) => (body.isolation.sourceUnchanged = false)), /stayed apart/);
  });

  test("a report about another cluster, trace, application or repair is refused", () => {
    refuses(checkout(({ run }) => (run.live.apiSha256 = "0".repeat(64))), /different clusters/);
    refuses(checkout(({ run }) => (run.live.memoryProof.digest = "0".repeat(64))), /another smoke test/);
    refuses(checkout(({ run }) => delete run.live), /names no smoke test/);
    refuses(checkout(({ body }) => (body.trace.title = "<img src=x>")), /another trace or application/);
    refuses(checkout(({ body }) => (body.incident.appSha256 = "0".repeat(64))), /another trace or application/);
    refuses(checkout(({ body }) => (body.interventions[0].patchedSha256 = "0".repeat(64))), /another version of a repair/);
  });

  test("texts with an unexpected form are refused, and the message does not repeat them", () => {
    const planted = "10.1.2.3 </script>";
    for (const change of [
      ({ body }: Any) => body.timeline[0].notes.push(planted),
      ({ body }: Any) => (body.reset.strict.reason = planted),
      ({ body }: Any) => body.captured.suspended.push(planted),
      ({ run }: Any) => (run.id = planted),
      ({ evidence }: Any) => evidence.counterfactuals.forEach((row: Any) => (row.reason = planted)),
    ]) assert.throws(checkout(change), (error) => error instanceof Refused && !error.message.includes("10.1"));
  });

  test("the last look at the files finds what must not be there, and does not repeat it", () => {
    const projection = project(sources);
    for (const planted of ["10.11.12.13", "fe80:0:0:0:1:2:3:4", "/Users/somebody/x", "/home/somebody", PLANTED.machine, PLANTED.instance, "forklab-run", "a.b@example.com", "Bearer abcdefghijkl", "ghp_abcdefghijklmnop", "VIRTAX_API", "c".repeat(64), "https://example.com/x.js", "http://localhost:80", "wss://example.com"]) {
      assert.throws(() => assertPublic("a file", `before ${planted} after`, projection), (error) => error instanceof Refused && !error.message.includes(planted), planted);
    }
    for (const secret of [ADDRESS, ADDRESS.slice(0, 12), ADDRESS.toUpperCase()]) assert.throws(() => assertPublic("a file", `x ${secret} x`, projection, sources), Refused);
    assertPublic("a file", `v 0.1.21 ${projection.incidents[0]!.origin.sourceDigest} ${LINKS[0]}`, projection, sources);
    const without = copy(sources);
    delete without.checkout.run.live;
    assert.throws(() => privateValues(Object.values(without)), /does not hold the private field/);
  });

  test("no text can leave its block of data", () => {
    const projection = copy(project(sources));
    projection.incidents[0].title = "</script><script>alert(1)</script><!--";
    const page = render(TEMPLATE, projection);
    assert.equal(page.match(/<\/script>/g)!.length, TEMPLATE.match(/<\/script>/g)!.length);
    assert.deepEqual(projectionIn(page), projection);
  });
});

describe("what the page answers", () => {
  const lamp = model.open(PUBLISHED.incidents[0]);
  const consoles = model.open(PUBLISHED.incidents[1]);
  const look = (ids: unknown, index = lamp) => {
    const { status, why, answer } = model.look(index, ids);
    return [status, why ?? answer.verdict];
  };

  test("a selection that was replayed has the answer that was recorded, in whatever order it is asked for", () => {
    for (const index of [lamp, consoles]) for (const answer of index.incident.answers) assert.equal(model.look(index, answer.kept).answer, answer);
    assert.deepEqual(look(["e03", "e06", "e09"]), ["recorded", "reproduces"]);
    assert.deepEqual(look(["e09", "e03", "e06", "e03"]), ["recorded", "reproduces"]);
    assert.deepEqual(look(new Set(["e09", "e06", "e03"])), ["recorded", "reproduces"]);
    assert.deepEqual(look(["e03", "e06"]), ["recorded", "clean"]);
    assert.deepEqual(look(["e06", "e09"]), ["recorded", "invalid"]);
    assert.deepEqual(look([]), ["recorded", "clean"]);
    assert.deepEqual(look(["i03", "i05", "i07", "i09"], consoles), ["recorded", "reproduces"]);
  });

  test("a selection that nobody replayed is unknown, even beside ones that were", () => {
    assert.deepEqual(look(["e03", "e06", "e09", "e11"]), ["unknown", "never-replayed"]);
    assert.deepEqual(look(["i03", "i05", "i07", "i09", "i11"], consoles), ["unknown", "never-replayed"]);
    assert.equal(model.look(lamp, ["e03", "e06", "e09", "e11"]).answer, null);
    // With one answer taken out of the data, that one is unknown too, and is not worked out from the others.
    const incident = copy(PUBLISHED.incidents[0]);
    incident.answers = incident.answers.filter(({ kept }: Any) => kept.join(" ") !== "e03 e06 e09");
    assert.deepEqual(look(["e03", "e06", "e09"], model.open(incident)), ["unknown", "never-replayed"]);
  });

  test("a selection that breaks a declared dependency is said to be that, and is no recorded result", () => {
    assert.deepEqual(look(["e03", "e09"]), ["impossible", "needs"]);
    assert.deepEqual(model.look(lamp, ["e09", "e10"]).missing, [{ id: "e09", needs: "e06" }, { id: "e10", needs: "e08" }]);
    assert.equal(model.look(lamp, ["e09"]).answer, null);
  });

  test("hostile and broken input gets no answer, and does no harm", () => {
    const hostile: unknown[] = [
      ["__proto__"], ["constructor"], ["toString"], ["hasOwnProperty", "e03"], ["e03 e06 e09"], ["e03", "e06 e09"], ["E03"], ["e03 "], [" e03"], ["e3"], ["e03\u0000"], ["\u043503"], [""], ["i03"],
      ["<img src=x onerror=alert(1)>"], ["</script><script>alert(1)</script>"], ["'; DROP TABLE answers; --"], ["${7*7}"], ["../../etc/passwd"], ["e".repeat(100_000)],
      [null], [undefined], [3], [["e03"]], [{ toString: () => "e03" }], [NaN], null, undefined, "e03", "__proto__", 3, true, {}, { length: 1, 0: "e03" }, () => ["e03"], new Map([["e03", 1]]),
    ];
    for (const wanted of hostile) {
      const found = model.look(lamp, wanted);
      assert.deepEqual([found.status, found.why, found.kept, found.answer], ["unknown", "not-a-selection", [], null], String(JSON.stringify(wanted)).slice(0, 60));
      assert.ok(model.nearest(lamp, wanted).answer.kept.length === 0);
      assert.doesNotThrow(() => model.without(lamp, wanted));
    }
    assert.equal(({} as Any).answers, undefined);
  });

  test("its own count gives the same claims, and the usual suspect is let go by the replays", () => {
    const count = (index: Any, length: number) => {
      const found = model.shorter(index, length) as { answer: Any }[];
      return { possible: found.length, replayed: found.filter(({ answer }) => answer !== null).length, failed: found.filter(({ answer }) => answer?.verdict === "reproduces").length };
    };
    assert.deepEqual(count(lamp, 3), PUBLISHED.incidents[0]!.shorter);
    assert.deepEqual(count(consoles, 4), PUBLISHED.incidents[1]!.shorter);
    assert.deepEqual([model.possible(lamp), model.possible(consoles)], [1536, 3072]);
    assert.ok(model.without(lamp, ["e08", "e10"]).failed > 0);
    for (const id of ["e03", "e06", "e09"]) assert.equal(model.without(lamp, [id]).failed, 0);
    const near = model.nearest(lamp, ["e03", "e06", "e09", "e11"]);
    assert.deepEqual([near.apart, near.answer.kept], [1, ["e03", "e06", "e09"]]);
  });
});

describe("what is published", () => {
  const [lamp, consoles] = PUBLISHED.incidents as [PublicIncident, PublicIncident];

  test("the page is the template with the published data in it, and passes the last look", () => {
    assert.equal(render(TEMPLATE, PUBLISHED), PAGE, "run: node scripts/build-demo.ts --page");
    assert.equal(asFile(projectionIn(PAGE)), readFileSync(join(DOCS, "projection.json"), "utf8"));
    for (const [name, text] of [["index.html", PAGE], ["projection.json", asFile(PUBLISHED)]] as const) assertPublic(name, text, PUBLISHED);
  });

  test("it holds what the live runs showed, and keeps the two kinds of claim apart", () => {
    assert.deepEqual([lamp.events.length, lamp.witness.length, lamp.claim, lamp.shorter, lamp.replays.total], [13, 3, "global-minimum", { possible: 40, replayed: 40, failed: 0 }, 99]);
    assert.deepEqual([consoles.events.length, consoles.witness.length, consoles.claim, consoles.shorter, consoles.replays.total], [12, 4, "1-minimal", { possible: 243, replayed: 23, failed: 0 }, 79]);
    assert.deepEqual([lamp, consoles, PUBLISHED.smoke, PUBLISHED.benchmark].map(({ cleanup }) => cleanup.left), [0, 0, 0, 0]);
    assert.deepEqual(lamp.repairs.map(({ verdict }) => verdict), ["fixes", "does-not-fix", "does-not-fix", "regression"]);
    const { pairs, medianMs, restartOverFork, pairsWonByFork, replays } = PUBLISHED.benchmark;
    const median = (values: number[]) => values.sort((a, b) => a - b)[2];
    assert.deepEqual([median(pairs.map(({ forkMs }) => forkMs)), median(pairs.map(({ restartMs }) => restartMs))], [medianMs.fork, medianMs.restart]);
    assert.equal(restartOverFork, Math.round((medianMs.restart / medianMs.fork) * 100) / 100);
    assert.deepEqual([pairsWonByFork, replays], [pairs.filter(({ forkMs, restartMs }) => forkMs < restartMs).length, { total: 90, asInDiagnosis: 90 }]);
  });

  test("it says what it is, has words for every event, loads nothing and sends nothing", () => {
    assert.equal(PUBLISHED.notice, "Derived from recorded live Virtax runs; no microVM executing in browser; raw private report not embedded; projection is not original signed proof");
    const app = scriptOf("app", PAGE);
    assert.ok(app.includes("data.notice"));
    for (const { events, witness, repairs } of PUBLISHED.incidents) {
      for (const { id } of events) assert.match(app, new RegExp(`\\b${id}: "`), id);
      for (const id of witness) assert.ok(app.split(`${id}: "`).length >= 3, `${id} has no explanation`);
      if (repairs === lamp.repairs) for (const { id } of repairs) assert.ok(app.includes(`"${id}": [`), id);
    }
    assert.match(PAGE, /content="default-src 'none'; script-src 'sha256-[^']+' 'sha256-[^']+'; style-src 'sha256-[^']+'; img-src data:; base-uri 'none'; form-action 'none'"/);
    for (const banned of [/<(?:script|img|iframe|video|audio|source|embed|object)[^>]*\ssrc=/i, /<link(?![^>]*rel="icon" href="data:)/i, /@import|url\((?!#)/i, /\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|import\(/, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/, /localStorage|sessionStorage|document\.cookie|indexedDB/, /<form/i, /autoplay/i, /\sstyle="/i, /\son[a-z]+="/i]) assert.doesNotMatch(PAGE, banned);
    const links = [...PAGE.matchAll(/href="([^"#][^"]*)"/g)].map(([, href]) => href!).filter((href) => !href.startsWith("data:"));
    assert.deepEqual([...new Set(links)].sort(), ["https://github.com/alexandrubala/RewindLens", "https://github.com/alexandrubala/RewindLens/releases/tag/demo-v2", "projection.json"]);
  });

  test("it is what the private reports give, where they are at hand", (t) => {
    const read = (path: string) => JSON.parse(readFileSync(join(ROOT, ".forklab/evidence", path), "utf8"));
    const paths = { checkout: "live-checkout/diagnosis.json", inventory: "live-inventory/diagnosis.json", smoke: "live-smoke/smoke.json", benchmark: "live-benchmark/benchmark.json", benchmarkSmoke: "live-smoke-ecr/smoke.json" };
    if (!Object.values(paths).every((path) => existsSync(join(ROOT, ".forklab/evidence", path)))) return t.skip("the private reports are not in this checkout");
    const real = Object.fromEntries(Object.entries(paths).map(([name, path]) => [name, read(path)])) as unknown as Sources;
    assert.equal(asFile(project(real)), asFile(PUBLISHED));
    for (const text of [PAGE, asFile(PUBLISHED)]) assertPublic("docs", text, PUBLISHED, real);
  });
});
