// The live figures that the documentation cites are those of the recorded runs, and nothing else of the reports gets out.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sealDiagnosis } from "../../src/causal/report.ts";
import { digestOf } from "../../src/core/canonical.ts";
import { privateValues, refuseUnfit } from "../../scripts/demo/publish.ts";
import { figuresOf, GUEST, projectEvidence, RUNS, SCAN, type PublicEvidence, type Report, type Scan } from "../../scripts/evidence/projection.ts";
import { figuresIn, passages, PLACES, run, withPassages } from "../../scripts/evidence/text.ts";
import { acceptAttested, OPERATOR } from "../../src/live/attested.ts";
import { readTrustedKey } from "../../src/core/signing.ts";
import { ROOT } from "../support/index.ts";
import { diagnosisOf } from "../support/page.ts";

const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const TEXT = read("docs/evidence.json");
const EVIDENCE = JSON.parse(TEXT) as PublicEvidence;
const WRITTEN = passages(EVIDENCE);
const DIGESTS = { digests: new Set([GUEST.slice(-64)]), secrets: new Set<string>() };

test("the documentation holds the passages that are written from the evidence", () => {
  for (const [path, names] of Object.entries(PLACES)) assert.equal(read(path), withPassages(read(path), names, WRITTEN), `${path} is not up to date. Run: node scripts/build-evidence.ts --text`);
});

test("no other live figure is cited anywhere: a time, a ratio or a count that no recorded run has is found", () => {
  const recorded = new Set(Object.values(WRITTEN).flatMap(figuresIn));
  assert.ok(recorded.size > 20, String(recorded.size));
  const strangers = (text: string) => figuresIn(text).filter((figure) => !recorded.has(figure));
  for (const path of ["README.md", "SECURITY.md", "guides/adapters.md", "guides/postgres-guest.md", "guides/prepared-disk-benchmark.md"]) assert.deepEqual(strangers(read(path)), [], path);
  assert.deepEqual(strangers("41.299 s, 41.300 s, 1.79×, 1.97×, 108/108 and 197/197"), ["41.300 s", "1.97×", "197/197"]);
});

test("the figures follow from the pairs, and the three ratios are told apart", () => {
  for (const it of EVIDENCE.runs) if (it.kind === "benchmark" && it.pairs !== null) assert.deepEqual(it.figures, figuresOf(it.pairs), it.name);
  const prepared = run(EVIDENCE, "benchmark", "live-v3-pristine-full");
  assert.deepEqual([prepared.figures, prepared.pairs!.length, prepared.replays, prepared.cleanup], [
    { medianForkMs: 41299.1, medianRestartMs: 74837.3, ratioOfMedians: 1.81, medianOfPairRatios: 1.79, pairsWonByFork: 6 }, 6, { made: 108, asTheDiagnosis: 108 }, { removed: 325, left: 0 },
  ]);
  const { eachReplayWithAllOfThatMs: each, preparingMs, removingMs } = prepared.prepared!;
  assert.deepEqual([(each.restart / each.fork).toFixed(2), preparingMs, removingMs], ["1.60", 82745.1, 186.7]);
  assert.match(WRITTEN["prepared"]!, /\*\*2\.98×\*\* is the median of the ratios of the pairs[^]*2\.99× is the ratio of the two medians[^]*2\.60× is what is left for each replay/);
  const latest = run(EVIDENCE, "benchmark", "live-v5-ff3da42-prepared-benchmark");
  assert.deepEqual([latest.figures, latest.replays, latest.cleanup], [{ medianForkMs: 16691.7, medianRestartMs: 54247.1, ratioOfMedians: 3.25, medianOfPairRatios: 3.25, pairsWonByFork: 6 }, { made: 108, asTheDiagnosis: 108 }, { removed: 455, left: 0 }]);
  const current = run(EVIDENCE, "benchmark", "live-v6-afd0b72-prepared-benchmark");
  assert.deepEqual([current.figures, current.replays, current.cleanup], [{ medianForkMs: 18459.6, medianRestartMs: 54803, ratioOfMedians: 2.97, medianOfPairRatios: 2.98, pairsWonByFork: 6 }, { made: 108, asTheDiagnosis: 108 }, { removed: 455, left: 0 }]);
  const newest = run(EVIDENCE, "benchmark", "live-v7-4de835e-prepared-benchmark");
  assert.deepEqual([newest.runId, newest.workloads, newest.parallel, newest.figures, newest.replays, newest.cleanup], ["20261227T215524Z-1731eb51", [1_000_000], 2, { medianForkMs: 18392.1, medianRestartMs: 54911.8, ratioOfMedians: 2.99, medianOfPairRatios: 2.98, pairsWonByFork: 6 }, { made: 108, asTheDiagnosis: 108 }, { removed: 455, left: 0 }]);
  const { eachReplayWithAllOfThatMs: charged, ...shared } = newest.prepared!;
  assert.deepEqual([shared, (charged.restart / charged.fork).toFixed(2)], [{ preparingMs: 25928.7, removingMs: 56.2 }, "2.60"]);
  const disk = run(EVIDENCE, "benchmark", "live-v5-ff3da42-disk-compare");
  assert.deepEqual([disk.diskContents, disk.figures, disk.replays, disk.cleanup], [{ files: 2583, bytes: 165029374, identical: true }, null, { made: 18, asTheDiagnosis: 18 }, { removed: 165, left: 0 }]);
  const cold = run(EVIDENCE, "benchmark", "live-benchmark");
  assert.deepEqual([cold.figures!.ratioOfMedians, cold.figures!.pairsWonByFork, cold.replays], [2.74, 5, { made: 90, asTheDiagnosis: 90 }]);
  const orders = run(EVIDENCE, "diagnosis", "live-v3-audit-orders");
  assert.deepEqual([orders.runId, orders.version, orders.commit, orders.events, orders.witness, orders.claim, orders.shorterReplayed, orders.replays, orders.marks, orders.cleanup], ["20261227T004104Z-6ffee2f8", "D", "952b4a9", 14, 3, "global-minimum", 70, 112, { forks: 104, same: 104, marks: 17 }, { removed: 230, left: 0 }]);
});

test("what is recorded is called recorded, by which version, and nothing is said of the code beside it", () => {
  for (const { version, commit } of EVIDENCE.runs) assert.ok(version in EVIDENCE.versions && /^[0-9a-f]{7}$/.test(commit));
  assert.match(WRITTEN["summary"]!, /each by the version named below/);
  assert.match(WRITTEN["summary"]!, /\*\*Speed, for one synthetic workload:\*\* starting again took 2\.98× as long as forking on version 7[^]*2\.74× as long on version A[^]*They are no promise for other work/);
  assert.match(WRITTEN["summary"]!, /Version 7 made and removed 2,235 resources in seven runs, and left none\./);
  assert.match(WRITTEN["summary"]!, /our own small model of a race that others reported against WooCommerce[^]*WooCommerce itself did not run on Virtax/);
  assert.match(WRITTEN["summary"]!, /Earlier versions, with one replay for most shorter selections/);
  assert.match(WRITTEN["runs"]!, /Nine versions made them/);
  assert.match(WRITTEN["prepared"]!, /^\*\*Version I \(`4de835e`\) ran it/);
  assert.match(WRITTEN["prepared"]!, /none of them speaks for the version above:[^]*\| H `afd0b72` \| `20261227T191222Z-6e95671b` \| 2\.98× \| 2\.97× \| 2\.59× \|/);
  assert.match(WRITTEN["runs"]!, /a run says nothing about a later version\*\*, the code beside this file included/);
  assert.match(WRITTEN["guest"]!, /That is no proof that it has no holes/);
  assert.match(WRITTEN["guest"]!, /What a version has not run on a cluster is not shown there by an earlier one/);
  assert.match(WRITTEN["prepared"]!, /One pair is not a timing comparison/);
});

test("version 7 is cited with what its seven runs showed, down to each count, and the runs before it are as they were", () => {
  const latest = EVIDENCE.runs.filter(({ version }) => version === "I");
  assert.deepEqual(latest.map(({ name, commit, runId, cleanup }) => [name, commit, runId, cleanup.removed, cleanup.left]), [
    ["live-v7-4de835e-smoke", "4de835e", "20261227T213511Z-73c479ed", 15, 0], ["live-v7-4de835e-reproduce", "4de835e", "20261227T214104Z-39f6dcc8", 19, 0],
    ["live-v7-4de835e-orders-1", "4de835e", "20261227T214221Z-f4881733", 607, 0], ["live-v7-4de835e-orders-2", "4de835e", "20261227T214553Z-c289b856", 607, 0], ["live-v7-4de835e-holds", "4de835e", "20261227T214922Z-d3719b25", 517, 0],
    ["live-v7-4de835e-node-smoke", "4de835e", "20261227T215328Z-6a5d4556", 15, 0], ["live-v7-4de835e-prepared-benchmark", "4de835e", "20261227T215524Z-1731eb51", 455, 0],
  ]);
  for (const name of ["live-v7-4de835e-smoke", "live-v7-4de835e-node-smoke"]) {
    const smoke = run(EVIDENCE, "smoke", name);
    assert.deepEqual([smoke.checksPassed, smoke.proofs], [35, ["memory", "disk", "isolation", "egress", "network"]], name);
  }
  const reproduced = run(EVIDENCE, "diagnosis", "live-v7-4de835e-reproduce");
  assert.deepEqual([reproduced.claim, reproduced.replays, reproduced.marks, "confirmations" in reproduced], ["reproduces", 4, { forks: 4, same: 4, marks: 17 }, false]);
  const said = (name: string) => {
    const { incident, events, witness, claim, shorterReplayed, shorterReplays, confirmations, rehearsals, replays, marks, repairs } = run(EVIDENCE, "diagnosis", name);
    return { incident, claim: [events, witness, claim], shorter: [shorterReplayed, shorterReplays, confirmations], rehearsals, replays, marks, repairs };
  };
  const orders = { incident: "orders", claim: [14, 3, "global-minimum"], shorter: [70, 140, 2], rehearsals: { asked: 22, shown: 22, replays: 44 }, replays: 200, marks: { forks: 184, same: 184, marks: 17 }, repairs: ["fixes", "does-not-fix", "does-not-fix", "regression"] };
  assert.deepEqual([said("live-v7-4de835e-orders-1"), said("live-v7-4de835e-orders-2")], [orders, orders]);
  assert.deepEqual(said("live-v7-4de835e-holds"), { incident: "holds", claim: [14, 3, "global-minimum"], shorter: [49, 98, 2], rehearsals: { asked: 26, shown: 26, replays: 52 }, replays: 170, marks: { forks: 152, same: 152, marks: 17 }, repairs: ["fixes", "fixes", "does-not-fix", "does-not-fix", "regression"] });
  // A report from before is not said to have confirmed what it did not.
  for (const it of EVIDENCE.runs) if (it.kind === "diagnosis" && it.version !== "I") assert.ok(!("confirmations" in it) && !("shorterReplays" in it) && !("rehearsals" in it), it.name);
  // All that was public before version 7, byte for byte as it was then.
  const before = EVIDENCE.runs.filter(({ version }) => version !== "I");
  assert.equal(before.length, 40);
  assert.equal(digestOf(before), "3b08c15ae9c2088b68332dd17e5767409c4f6c31a3bb6fa8ca03888030053a47");
});

test("nothing is public but numbers, run ids, and words that are written down here", () => {
  refuseUnfit("docs/evidence.json", TEXT, DIGESTS);
  const words = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === "string") words.add(value);
    else if (typeof value === "object" && value !== null) for (const each of Object.values(value)) visit(each);
  };
  visit({ runs: EVIDENCE.runs, guest: { ...EVIDENCE.guest, image: "" } });
  const known = new Set([...RUNS.flatMap(({ name, version, commit, image }) => [name, version, commit, image]), "smoke", "diagnosis", "benchmark", "memory", "disk", "isolation", "egress", "network", "checkout", "inventory", "payouts", "orders", "holds", "diagnosed", "measured", "inconclusive", "global-minimum", "1-minimal", "reproduces", "fixes", "does-not-fix", "regression", "fork", "restart", "made from the image for every start", "prepared once, and copied for both arms", "Trivy 0.77.0", ""]);
  for (const word of words) assert.ok(known.has(word) || /^\d{8}T\d{6}Z-[0-9a-f]{8}$/.test(word) || /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(word), word);
  for (const planted of ["10.0.0.7", "mch_0123456789abcdef", "f".repeat(64), "/Users/somebody/x", "https://cluster.example/"]) assert.throws(() => refuseUnfit("a text", `${TEXT}${planted}`, DIGESTS), /nothing was written/, planted);
});

test("a report that is not live, or was changed, is not cited", async () => {
  const scan = { CreatedAt: "2026-12-27T00:00:00Z", Metadata: { RepoDigests: [GUEST] } } satisfies Scan;
  const local = await diagnosisOf("checkout");
  const only = (report: object) => new Proxy({}, { get: () => report }) as Record<string, Report>;
  assert.throws(() => projectEvidence({}, scan), /a report is missing/);
  assert.throws(() => projectEvidence(only(local), scan), /not intact, or not live|smoke/);
  assert.throws(() => projectEvidence(only(sealDiagnosis(local.run, local.body, local.evidence)), scan), /nothing|not/);
});

test("it is what the private reports give, where they are at hand", (t) => {
  const pathOf = ({ name, file }: (typeof RUNS)[number]) => join(ROOT, ".forklab/evidence", name, file);
  if (!RUNS.every((each) => existsSync(pathOf(each)))) return t.skip("the private reports are not in this checkout");
  const reports = Object.fromEntries(RUNS.map((each) => [each.name, JSON.parse(readFileSync(pathOf(each), "utf8")) as Report]));
  const scan = JSON.parse(read(`.forklab/evidence/${SCAN}`)) as Scan;
  assert.deepEqual(JSON.parse(JSON.stringify(projectEvidence(reports, scan))), EVIDENCE);
  refuseUnfit("docs/evidence.json", TEXT, { ...DIGESTS, secrets: privateValues(Object.values(reports)) });
  // A changed figure does not get through, and neither does one that was sealed again but is no longer live.
  const changed = structuredClone(reports) as Record<string, any>;
  changed["live-v3-pristine-full"].evidence.samples[0].totalMs = 1;
  assert.throws(() => projectEvidence(changed, scan), /not intact/);
  // Nor one that is whole and live, and that nobody has read.
  assert.throws(() => projectEvidence({ ...reports, "live-v3-audit-orders": reports["live-v3-hardening-orders"]! }, scan), /other conclusions than those that were read/);
  // Nor one of version 7 in the place of another with the same conclusions, one with a word added beside them, or one that lost a replay.
  const [first, second] = ["live-v7-4de835e-orders-1", "live-v7-4de835e-orders-2"] as const;
  assert.throws(() => projectEvidence({ ...reports, [first]: reports[second]! }, scan), /complete report .* differs/);
  for (const name of RUNS.filter(({ version }) => version === "I").map((each) => each.name)) assert.throws(() => projectEvidence({ ...reports, [name]: { ...reports[name]!, added: true } as unknown as Report }, scan), /complete report .* differs/, name);
  const lost = structuredClone(reports) as Record<string, any>;
  lost["live-v7-4de835e-holds"].evidence.counterfactuals.pop();
  assert.throws(() => projectEvidence(lost, scan), /not intact|complete report .* differs/);
  assert.throws(() => projectEvidence(reports, { ...scan, Metadata: { RepoDigests: ["another"] } }), /the scan is of another image/);
});

test("the two smoke tests of version 7 were signed, and the five runs after them rest on those very tests, where the private files are at hand", (t) => {
  const private_ = join(ROOT, ".forklab/evidence");
  const ofLatest = RUNS.filter(({ version }) => version === "I");
  const signed = ofLatest.filter(({ file }) => file === "smoke.json").map((each) => {
    const files = existsSync(join(private_, each.name)) ? readdirSync(join(private_, each.name)) : [];
    return { ...each, proof: files.find((name) => name.endsWith("proof.json")), key: files.find((name) => name.endsWith(".pub")) };
  });
  assert.equal(signed.length, 2);
  if (signed.some(({ proof, key }) => proof === undefined || key === undefined)) return t.skip("the signed proofs are not in this checkout");
  for (const { name, digest, image, proof, key } of signed) {
    const given = JSON.parse(readFileSync(join(private_, name, proof!), "utf8"));
    const { statement } = given.attestation;
    // They have expired since. What is asked here is whether each was good when it was made.
    const wanted = { apiSha256: statement.apiSha256, image: statement.image, now: new Date(Date.parse(statement.issuedAt)), trusted: readTrustedKey(join(private_, name, key!)), audience: OPERATOR };
    assert.equal(acceptAttested(given, wanted).digest, digest, name);
    assert.throws(() => acceptAttested({ ...given, attestation: { ...given.attestation, statement: { ...statement, once: !statement.once } } }, wanted), /its signature does not hold/);
    const after = ofLatest.filter((each) => each.file !== "smoke.json" && each.image === image);
    assert.equal(after.length, image === "the PostgreSQL guest" ? 4 : 1);
    for (const { name: later, file } of after) {
      const { run: made } = JSON.parse(readFileSync(join(private_, later, file), "utf8"));
      assert.deepEqual([made.live.memoryProof.digest, made.live.apiSha256], [digest, statement.apiSha256], later);
    }
  }
});
