// The public demo: what may get out of a private report, and what the page answers. The reports here come from replays in
// this process and from the vendor's SIMULATED cluster. Where the projection asks for a live run, the tests make one up on
// the spot, in memory: no cluster was involved, and none of it is kept.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import vm from "node:vm";
import { FOLDERS, needAllRead, project, projectBenchmark, projectIncident, projectPostgres, projectPrepared, projectReproduction, projectSmoke, Refused, type Projection, type PublicIncident, type Sources } from "../../scripts/demo/projection.ts";
import { asFile, assertPublic, LINKS, privateValues, projectionIn, render } from "../../scripts/demo/publish.ts";
import { GUEST, RUNS, SCAN, needGuest, type Scan } from "../../scripts/evidence/projection.ts";
import { benchmark } from "../../src/benchmark/benchmark.ts";
import { figuresOf } from "../../src/benchmark/prepared.ts";
import { sealBenchmark } from "../../src/benchmark/report.ts";
import { compare, summarize } from "../../src/benchmark/summary.ts";
import { sealDiagnosis, type DiagnosisReport } from "../../src/causal/report.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { sealSmoke, type SmokeEvidence } from "../../src/live/smoke.ts";
import { ROOT } from "../support/index.ts";
import { MARKS, ordersFrom, reproductionFrom, type MadeUp } from "../support/made-up-orders.ts";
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
  id, startedAt: "2026-01-01T00:00:00.000Z", durationMs: 1234, maxParallel: 2, node: "v22.0.0", platform: "test",
  live: { build: smoke.body.cluster.build, apiSha256: ADDRESS, memoryProof: { runId: smoke.body.run.id, digest: smoke.digest, finishedAt: smoke.body.run.finishedAt } },
});
/** As if it had been made on a cluster, with the kind of values in it that must never get out. */
function madeUpLive(report: DiagnosisReport, smoke: SmokeEvidence, change: (report: Any) => void = () => {}): DiagnosisReport {
  const made = copy(report);
  Object.assign(made.body, { provider: VIRTAX, forks: "memory" });
  made.run = runOf("20260101T000000Z-0000000a", smoke);
  made.evidence.sourceInstance = PLANTED.instance;
  // A machine and a disk for each fork, as on a cluster. All of their names begin with the planted one, so a search for that finds any of them.
  for (const [index, row] of made.evidence.counterfactuals.entries()) {
    const [id, disk] = [PLANTED.machine, PLANTED.disk].map((planted) => (index === 0 ? planted : `${planted}${index.toString(16).padStart(4, "0")}`));
    Object.assign(row, { branch: { ...row.branch, id, disk }, instance: PLANTED.instance, cleanup: { removed: [id, disk], left: [] } });
  }
  change(made);
  return JSON.parse(JSON.stringify(sealDiagnosis(made.run, made.body, made.evidence)));
}

const SCANNED = { Trivy: { Version: "1.2.3" }, CreatedAt: "2026-01-01T00:00:00Z", Metadata: { RepoDigests: [GUEST] }, Results: [{ Type: "alpine", Packages: [{}, {}] }, { Type: "node-pkg", Packages: [{}] }] } satisfies Scan;
/** The agent as versions A and C had it. */
const EARLIER = ["23cf0759b218d6d225b72ef0ece5fe631f6dd2cf8b41ba05be828733f8f382dc", "8b5f0199d93ce43c2c52e136542347192418465d729655d79a4637332cd788a4"] as const;
const given = (smoke: SmokeEvidence, id: string, more: Partial<MadeUp> = {}): MadeUp => ({ smoke, ids: PLANTED, run: runOf(id, smoke), ...more });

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
  // The same samples once more, as if every machine had booted a copy of one prepared disk.
  const ready = copy(made);
  const [preparation, removal] = [{ ms: 100, disk: { id: PLANTED.disk, name: "ready", label: "ready", digest: null, reference: GUEST, sizeBytes: 1 } }, { ms: 10, removed: [PLANTED.disk], left: [] }];
  Object.assign(ready.body, { schema: "rewind.prepared-benchmark/1", bootDisk: null, holds: null });
  for (const sample of ready.evidence.samples) sample.operations = [{ operation: "source.pristine-copy", ms: 1 }];
  Object.assign(ready.evidence, { preparation, removal, ...figuresOf(ready.body, { samples: ready.evidence.samples, preparation, removal }) });
  sources = {
    checkout: madeUpLive(checkout, smoke), inventory: madeUpLive(inventory, smoke), smoke, benchmarkSmoke: smoke, ordersSmoke: smoke, preparedSmoke: smoke,
    orders: ordersFrom(PUBLISHED, given(smoke, "20260101T000000Z-0000000d")),
    ordersC: ordersFrom(PUBLISHED, given(smoke, "20260101T000000Z-0000000e", { guestSha256: EARLIER[1] })),
    ordersA: ordersFrom(PUBLISHED, given(smoke, "20260101T000000Z-0000000f", { guestSha256: EARLIER[0] })),
    reproduction: reproductionFrom(PUBLISHED, given(smoke, "20260101T000000Z-00000010")),
    prepared: JSON.parse(JSON.stringify(sealBenchmark(runOf("20260101T000000Z-00000011", smoke), ready.body, ready.evidence))),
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
    const projection = project(sources, SCANNED);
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
    assert.equal(asFile(project(copy(sources), SCANNED)), asFile(projection));
  });

  test("how often a shorter selection was confirmed is said for a strict report, and one from before says nothing of it", async () => {
    assert.equal(projectIncident("checkout", sources.checkout, sources.smoke).confirmations, 2);
    const before = madeUpLive(await diagnosisOf("checkout", { exact: true, confidence: "legacy" }), sources.smoke);
    const projected = projectIncident("checkout", before, sources.smoke);
    assert.ok(!("confirmations" in projected));
    assert.deepEqual([projected.claim, projected.shorter], ["global-minimum", { possible: 40, replayed: 40, failed: 0 }]);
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
    const projection = project(theirs, SCANNED);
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
    refuses(checkout(({ body }) => body.search.exact.lengths.pop()), /smallest witness that its replays do not show/);
    refuses(checkout(({ body }) => (body.settings.confidence = "certain")), /a confidence that is not known here/);
    // Two replays on one fork are one replay that was written down twice.
    refuses(checkout(({ evidence }) => {
      const [one, other] = evidence.counterfactuals.filter(({ purpose, kept }: Any) => purpose === "exact" && kept.join() === evidence.counterfactuals.find(pair).kept.join());
      other.branch.id = one.branch.id;
    }), /each on a fork of its own/);
    refuses(checkout(({ evidence }) => (evidence.counterfactuals = evidence.counterfactuals.filter(({ kept }: Any) => kept.join(" ") !== "e03 e06"))), /no replay for a deletion/);
    refuses(checkout(({ body }) => (body.interventions[1].verdict = "fixes")), /does not follow from its tests/);
    // A repair, a control and a fresh start need their second replay as well, and it has to show the same.
    for (const purpose of ["intervention", "control", "reset"]) {
      const last = ({ evidence }: Any) => evidence.counterfactuals.findLast((row: Any) => row.purpose === purpose);
      refuses(checkout((report) => (last(report).fingerprint = "0".repeat(64))), /claims what its replays do not show/);
      refuses(checkout((report) => (report.evidence.counterfactuals = report.evidence.counterfactuals.filter((row: Any) => row !== last(report)))), /claims what its replays do not show/);
    }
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

  /** The three reports on `orders`, with a change to one of them. */
  const vase = (change: (report: Any) => void) => ordersFrom(PUBLISHED, given(sources.smoke, "20260101T000000Z-0000000d"), change);
  const earlier = () => [["ordersC", sources.ordersC], ["ordersA", sources.ordersA]] as const;
  const postgres = (change: (report: Any) => void) => () => projectPostgres(vase(change), earlier());

  test("the PostgreSQL case is what its named fields say: a report with those and made-up private values gives it again", () => {
    const published = PUBLISHED.incidents[2]!;
    const made = projectIncident("orders", sources.orders, sources.smoke);
    assert.deepEqual({ ...made, origin: published.origin }, published);
    assert.deepEqual({ ...projectPostgres(sources.orders, earlier()), before: PUBLISHED.postgres.before }, PUBLISHED.postgres);
    const again = projectReproduction(sources.reproduction, sources.smoke);
    assert.deepEqual({ ...again, origin: PUBLISHED.audited.origin, smoke: PUBLISHED.audited.smoke }, PUBLISHED.audited);
    // The marks are counted, and not one of their values is told, nor the digest of all of them.
    const text = asFile(project(sources, SCANNED));
    const secrets = privateValues(Object.values(sources));
    const digests = new Set(sources.orders.evidence.counterfactuals.map(({ continuity }) => continuity!));
    for (const secret of [...Object.values(MARKS).filter((value) => typeof value === "string"), ...digests]) assert.ok(secrets.has(secret) && !text.includes(secret), "a value of a mark got out");
    for (const [name, value] of Object.entries(MARKS)) {
      assert.ok(!secrets.has(name));
      if (typeof value === "number") assert.ok(!text.includes(String(value)), `the value of ${name} got out`);
    }
  });

  test("an open transaction that was not carried on, or was another one, is not shown", () => {
    const row = (report: Any) => report.evidence.counterfactuals[0];
    const check = (report: Any, id: string) => report.body.captured.checks.find((each: Any) => each.id === id);
    refuses(postgres((report) => (row(report).continuity = "0".repeat(64))), /does not carry on what was captured/);
    refuses(postgres((report) => delete row(report).continuity), /does not carry on what was captured/);
    refuses(postgres((report) => delete report.evidence.sourceContinuity), /does not carry on what was captured/);
    refuses(postgres((report) => report.body.captured.continuity.push("shop-1.password")), /a continuity that nobody has read/);
    refuses(postgres((report) => (report.body.captured.continuity[1] = report.body.captured.continuity[0])), /marks of something else/);
    refuses(postgres((report) => (report.body.captured.continuity = report.body.captured.continuity.filter((name: string) => !name.startsWith("shop-1")))), /marks of something else/);
    for (const change of [
      (report: Any) => check(report, "transaction-is-open").actual["shop-1"] = "idle",
      (report: Any) => Object.assign(check(report, "stock-it-has-read"), { expected: [], actual: [] }),
      (report: Any) => (check(report, "its-last-statement").pass = false),
      (report: Any) => report.body.captured.checks.pop(),
      (report: Any) => report.body.captured.checks.push({ id: "host", pass: true, expected: "10.1.2.3", actual: "10.1.2.3" }),
    ]) refuses(postgres(change), /captured at another moment/);
  });

  test("words, agents and verdicts of the PostgreSQL case that nobody has read are refused, however well they are sealed", () => {
    const orders = (change: (report: Any) => void) => () => projectIncident("orders", vase(change), sources.smoke);
    refuses(orders(({ body }) => body.timeline[0].notes.push("order O-103: 201 {\"customer\":\"somebody\"}")), /a note that nobody has read/);
    refuses(orders(({ evidence }) => evidence.counterfactuals.forEach((each: Any) => (each.reason = "could not reach db.internal"))), /a reason that nobody has read/);
    refuses(orders(({ body }) => (body.captured.suspended = ["order O-999"])), /a task that nobody has read/);
    refuses(orders(({ body }) => (body.incident.guestSha256 = "0".repeat(64))), /changed since it was read/);
    refuses(orders(({ body }) => (body.interventions[1].verdict = "regression")), /does not follow from its tests/);
    refuses(orders(({ body }) => (body.interventions[3].verdict = "does-not-fix")), /does not follow from its tests/);
    refuses(orders(({ body }) => (body.interventions[1].witness.reproduces = body.interventions[1].recorded.reproduces = false)), /does not follow from its tests/);
    refuses(orders(({ evidence }) => evidence.counterfactuals.splice(evidence.counterfactuals.findIndex(({ purpose }: Any) => purpose === "exact"), 1)), /smallest witness that its replays do not show/);
    refuses(postgres(({ body }) => (body.unrepaired.witness = { ...body.unrepaired.witness, pass: true, reproduces: false })), /tell the broken program from a good one/);
    refuses(postgres(({ body }) => (body.unrepaired.sound = false)), /tell the broken program from a good one/);
  });

  test("an earlier diagnosis with other conclusions, and a reproduction with more to it, are refused", () => {
    const with_ = (change: (report: Any) => void) => () => projectPostgres(sources.orders, [["ordersC", ordersFrom(PUBLISHED, given(sources.smoke, "20260101T000000Z-0000000e", { guestSha256: EARLIER[1] }), change)]]);
    refuses(with_(({ body }) => (body.interventions[0].verdict = "regression")), /came to other conclusions/);
    refuses(with_(({ evidence }) => (evidence.counterfactuals[0].continuity = "0".repeat(64))), /came to other conclusions/);
    refuses(with_(({ body }) => (body.provider = mocks.checkout.body.provider)), /is not live/);
    const twice = (change: (report: Any) => void) => () => projectReproduction(reproductionFrom(PUBLISHED, given(sources.smoke, "20260101T000000Z-00000010"), change), sources.smoke);
    refuses(twice(({ evidence }) => (evidence.counterfactuals.at(-1).verdict = "clean")), /does not show the failure, or shows it without any event/);
    refuses(twice(({ evidence }) => (evidence.counterfactuals[0].verdict = "reproduces")), /does not show the failure, or shows it without any event/);
    refuses(twice(({ evidence }) => evidence.counterfactuals.push({ ...evidence.counterfactuals[0], purpose: "reduce" })), /other replays than a reproduction/);
    refuses(twice(({ evidence }) => evidence.counterfactuals.pop()), /other replays than a reproduction/);
    refuses(twice(({ body }) => (body.claim = "global-minimum")), /other replays than a reproduction/);
    refuses(twice(({ evidence }) => (evidence.counterfactuals[1].continuity = "0".repeat(64))), /does not carry on what was captured/);
  });

  test("the comparison on a prepared disk is not taken for the older one, nor the older one for it", () => {
    const shown = projectPrepared(sources.prepared, sources.smoke);
    assert.deepEqual([shown.pairs.length, shown.replays.asInDiagnosis, shown.cleanup.left], [5, shown.replays.total, 0]);
    refuses(() => projectPrepared(sources.benchmark as Any, sources.smoke), /is none/);
    refuses(() => projectBenchmark(sources.prepared as Any, sources.smoke), /./);
    const faster = copy(sources.prepared);
    faster.evidence.samples.forEach((sample: Any) => sample.arm === "fork" && (sample.totalMs = 1));
    refuses(() => projectPrepared(faster, sources.smoke), /not intact/);
    refuses(() => projectPrepared(JSON.parse(JSON.stringify(sealBenchmark(faster.run, faster.body, faster.evidence))), sources.smoke), /do not follow from its samples/);
  });

  test("a build takes the very reports that were read, in the image that was looked at, and no other", () => {
    for (const [name, folder] of Object.entries(FOLDERS)) assert.match(RUNS.find((each) => each.name === folder)?.digest ?? "", /^[0-9a-f]{64}$/, `${name} is held to no digest`);
    // Whole, live, consistent, and with a fitting seal. But nobody has read them.
    refuses(() => needAllRead(sources), /other conclusions than those that were read/);
    const digestOf = (name: keyof typeof FOLDERS) => RUNS.find((each) => each.name === FOLDERS[name])!.digest!;
    const one = (name: "orders" | "ordersSmoke", report: object) => () => needAllRead({ [name]: { ...report, digest: digestOf(name) } } as Any);
    // The V6 reports also bind the entire recorded report, not only its conclusions. A fabricated report cannot pass.
    refuses(one("orders", sources.orders), /complete report .* differs/);
    refuses(() => needGuest("H", { ...sources.orders, run: { ...sources.orders.run, image: { reference: "postgres:18", digest: null } } }, "the PostgreSQL guest"), /was in another image/);
    assert.throws(() => project(sources, { ...SCANNED, Metadata: { RepoDigests: ["another@sha256:0"] } }), /the scan is of another image/);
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
    const projection = project(sources, SCANNED);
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
    const projection = copy(project(sources, SCANNED));
    projection.incidents[0].title = "</script><script>alert(1)</script><!--";
    const page = render(TEMPLATE, projection);
    assert.equal(page.match(/<\/script>/g)!.length, TEMPLATE.match(/<\/script>/g)!.length);
    assert.deepEqual(projectionIn(page), projection);
  });
});

describe("what the page answers", () => {
  const lamp = model.open(PUBLISHED.incidents[0]);
  const consoles = model.open(PUBLISHED.incidents[1]);
  const vase = model.open(PUBLISHED.incidents[2]);
  const look = (ids: unknown, index = lamp) => {
    const { status, why, answer } = model.look(index, ids);
    return [status, why ?? answer.verdict];
  };

  test("a selection that was replayed has the answer that was recorded, in whatever order it is asked for", () => {
    for (const index of [lamp, consoles, vase]) for (const answer of index.incident.answers) assert.equal(model.look(index, answer.kept).answer, answer);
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

  test("for the open transaction too it tells what was recorded, what cannot happen and what nobody tried", () => {
    assert.deepEqual(look(["p06", "p08", "p11"], vase), ["recorded", "reproduces"]);
    for (const [without, kept] of [["p06", ["p11"]], ["p08", ["p06", "p11"]], ["p11", ["p06", "p08"]]] as const) assert.deepEqual(look(kept, vase), ["recorded", "clean"], without);
    assert.deepEqual(look(["p05", "p11"], vase), ["recorded", "other-failure"]);
    assert.deepEqual(look(["p08", "p11"], vase), ["impossible", "needs"]);
    assert.deepEqual(model.look(vase, ["p08", "p11"]).missing, [{ id: "p08", needs: "p06" }]);
    // The witness is in it, and still nobody has seen what it does.
    assert.deepEqual(look(["p06", "p08", "p11", "p13"], vase), ["unknown", "never-replayed"]);
    assert.equal(model.look(vase, ["p06", "p08", "p11", "p13"]).answer, null);
    for (const id of ["p06", "p08", "p11"]) assert.equal(model.without(vase, [id]).failed, 0);
    assert.ok(model.without(vase, ["p09", "p10", "p12"]).failed > 0);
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
    assert.deepEqual(count(vase, 3), PUBLISHED.incidents[2]!.shorter);
    assert.deepEqual([model.possible(lamp), model.possible(consoles), model.possible(vase)], [1536, 3072, 6912]);
    assert.ok(model.without(lamp, ["e08", "e10"]).failed > 0);
    for (const id of ["e03", "e06", "e09"]) assert.equal(model.without(lamp, [id]).failed, 0);
    const near = model.nearest(lamp, ["e03", "e06", "e09", "e11"]);
    assert.deepEqual([near.apart, near.answer.kept], [1, ["e03", "e06", "e09"]]);
  });

  test("how often the shorter selections were replayed is counted from the replays, and nothing older is passed off as confirmed twice", () => {
    // Up to version 6 one replay was enough for most of them, and the page has to say that.
    assert.deepEqual([lamp, vase].map((index) => ({ ...model.confirmed(index) })), [{ once: 36, more: 4, least: 1, asked: null }, { once: 66, more: 4, least: 1, asked: null }]);
    const strict = copy(PUBLISHED.incidents[0]);
    strict.confirmations = 2;
    for (const answer of strict.answers) if (answer.kept.length < 3) answer.replays = Math.max(2, answer.replays);
    assert.deepEqual({ ...model.confirmed(model.open(strict)) }, { once: 0, more: 40, least: 2, asked: 2 });
    // What a file says of itself does not hide a selection that was replayed once.
    strict.answers.find(({ kept }: Any) => kept.length === 1).replays = 1;
    assert.deepEqual({ ...model.confirmed(model.open(strict)) }, { once: 1, more: 39, least: 1, asked: 2 });
  });
});

describe("what is published", () => {
  const [lamp, consoles, vase] = PUBLISHED.incidents as [PublicIncident, PublicIncident, PublicIncident];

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

  test("the PostgreSQL case is the newest whole diagnosis, by the code that is named", () => {
    assert.deepEqual([vase.origin.runId, vase.origin.sourceDigest.slice(0, 16), PUBLISHED.commits["orders"]], ["20261227T190936Z-05b6e118", "ab3420173b5384b5", "afd0b72"]);
    assert.deepEqual([vase.events.length, vase.witness, vase.claim, vase.shorter, vase.replays.total, vase.cleanup], [14, ["p06", "p08", "p11"], "global-minimum", { possible: 70, replayed: 70, failed: 0 }, 112, { removed: 343, left: 0 }]);
    assert.deepEqual([vase.reductions.map((ids) => ids.length), vase.deletions.map(({ verdict, replays }) => [verdict, replays])], [[8, 6, 4, 3], [["clean", 2], ["clean", 2], ["clean", 2]]]);
    assert.deepEqual(vase.repairs.map(({ id, verdict }) => [id, verdict]), [["guarded-update", "fixes"], ["lock-on-read", "does-not-fix"], ["repeatable-read", "does-not-fix"], ["send-what-is-left", "regression"]]);
    // Two pass what one would usually test, and still sell the captured vase.
    assert.deepEqual(vase.repairs.filter(({ checks }) => checks.cleanRoom.pass && checks.ordinary.pass && checks.witness.reproduces).map(({ id }) => id), ["lock-on-read", "repeatable-read"]);
    const { continuity, before, moment } = PUBLISHED.postgres;
    assert.deepEqual(continuity, { marks: 17, forks: 104, same: 104, of: { application: 2, postgres: 3, connections: [6, 6] } });
    assert.deepEqual([moment.open, moment.read["VASE"], before.map(({ version, commit, forks, same }) => [version, commit, forks, same])], ["shop-1", 1, [["C", "b1ebe39", 104, 104], ["A", "f8bc151", 104, 104]]]);
    const { audited, checks, guest } = PUBLISHED;
    assert.deepEqual([audited.clean, audited.reproduces, audited.continuity, audited.cleanup, audited.smoke.checksPassed], [2, 2, { marks: 17, forks: 4, same: 4 }, { removed: 19, left: 0 }, 35]);
    assert.deepEqual([checks, guest.knownFindings, guest.packages], [{ commit: "afd0b72", tests: { passed: 1149, of: 1149 }, findingsFixed: 8, refusedAttempts: 32 }, 0, { alpine: 45, npm: 15 }]);
  });

  test("the two comparisons stay apart, and the three figures of the newer one are what their names say", () => {
    const { prepared, benchmark: older, commits } = PUBLISHED;
    assert.deepEqual([prepared.pairs.length, prepared.pairsWonByFork, prepared.replays, prepared.cleanup, commits["prepared"]], [6, 6, { total: 108, asInDiagnosis: 108 }, { removed: 455, left: 0 }, "afd0b72"]);
    assert.deepEqual([prepared.medianOfPairRatios, prepared.ratioOfMedians, prepared.preparing.ratio, older.restartOverFork], [2.98, 2.97, 2.59, 2.74]);
    const middle = (values: number[]) => values.sort((a, b) => a - b).slice(2, 4).reduce((sum, each) => sum + each / 2, 0);
    const hundredths = (value: number) => Math.round(value * 100) / 100;
    assert.equal(hundredths(middle(prepared.pairs.map(({ forkMs, restartMs }) => restartMs / forkMs))), prepared.medianOfPairRatios);
    assert.equal(hundredths(middle(prepared.pairs.map(({ restartMs }) => restartMs)) / middle(prepared.pairs.map(({ forkMs }) => forkMs))), prepared.ratioOfMedians);
    const app = scriptOf("app", PAGE);
    for (const said of ["An older figure, and another question.", "do not read this one as the other", "The measurements apply to that version and this workload only", "That is no certificate", "So this is not “no holes”", "This was tested in local containers, and not on the cluster", "No incident in production was diagnosed", "The page does not guess"]) assert.ok(app.includes(said), said);
  });

  test("it says what it is, has words for every event, loads nothing and sends nothing", () => {
    assert.equal(PUBLISHED.notice, "Derived from recorded live Virtax runs; no microVM executing in browser; raw private report not embedded; projection is not original signed proof");
    const app = scriptOf("app", PAGE);
    assert.ok(app.includes("data.notice"));
    for (const { events, witness, repairs } of PUBLISHED.incidents) {
      for (const { id } of events) assert.match(app, new RegExp(`\\b${id}: "`), id);
      for (const id of witness) assert.ok(app.split(`${id}: "`).length >= 3, `${id} has no explanation`);
      if (repairs !== consoles.repairs) for (const { id } of repairs) assert.match(app, new RegExp(`"${id}": (?:\\["|")`), id);
    }
    assert.match(PAGE, /content="default-src 'none'; script-src 'sha256-[^']+' 'sha256-[^']+'; style-src 'sha256-[^']+'; img-src data:; base-uri 'none'; form-action 'none'"/);
    for (const banned of [/<(?:script|img|iframe|video|audio|source|embed|object)[^>]*\ssrc=/i, /<link(?![^>]*rel="icon" href="data:)/i, /@import|url\((?!#)/i, /\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|import\(/, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/, /localStorage|sessionStorage|document\.cookie|indexedDB/, /<form/i, /autoplay/i, /\sstyle="/i, /\son[a-z]+="/i]) assert.doesNotMatch(PAGE, banned);
    const links = [...PAGE.matchAll(/href="([^"#][^"]*)"/g)].map(([, href]) => href!).filter((href) => !href.startsWith("data:"));
    assert.deepEqual([...new Set(links)].sort(), ["https://github.com/alexandrubala/RewindLens", "https://github.com/alexandrubala/RewindLens/releases/tag/demo-v6", "projection.json"]);
  });

  test("it is what the private reports give, where they are at hand", (t) => {
    const read = (path: string) => JSON.parse(readFileSync(join(ROOT, ".forklab/evidence", path), "utf8"));
    const paths = Object.entries(FOLDERS).map(([name, folder]) => [name, join(folder, RUNS.find((each) => each.name === folder)!.file)] as const);
    if (![...paths.map(([, path]) => path), SCAN].every((path) => existsSync(join(ROOT, ".forklab/evidence", path)))) return t.skip("the private reports are not in this checkout");
    const real = Object.fromEntries(paths.map(([name, path]) => [name, read(path)])) as unknown as Sources;
    needAllRead(real);
    assert.equal(asFile(project(real, read(SCAN))), asFile(PUBLISHED));
    for (const text of [PAGE, asFile(PUBLISHED)]) assertPublic("docs", text, PUBLISHED, real);
    // One bit of a report is enough to stop the build, and so is one report in the place of another.
    const other = copy(real);
    other.orders.body.interventions[1].verdict = "fixes";
    assert.throws(() => project(other, read(SCAN)), Refused);
    assert.throws(() => needAllRead({ ...real, orders: real.ordersC }), /other conclusions than those that were read/);
    const old = "live-v5-ff3da42-prepared-benchmark/benchmark.json";
    const previous = read(old);
    assert.equal(previous.digest, real.prepared.digest, "the conclusions are identical even though the timing samples differ");
    assert.throws(() => needAllRead({ ...real, prepared: previous }), /complete report .* differs/);
  });
});
