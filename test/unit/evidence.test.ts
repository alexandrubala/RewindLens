// The live figures that the documentation cites are those of the recorded runs, and nothing else of the reports gets out.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sealDiagnosis } from "../../src/causal/report.ts";
import { privateValues, refuseUnfit } from "../../scripts/demo/publish.ts";
import { figuresOf, GUEST, projectEvidence, RUNS, SCAN, type PublicEvidence, type Report, type Scan } from "../../scripts/evidence/projection.ts";
import { figuresIn, passages, PLACES, run, withPassages } from "../../scripts/evidence/text.ts";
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
  assert.match(WRITTEN["prepared"]!, /\*\*2\.98×\*\* is the median of the ratios of the pairs[^]*2\.97× is the ratio of the two medians[^]*2\.59× is what is left for each replay/);
  const latest = run(EVIDENCE, "benchmark", "live-v5-ff3da42-prepared-benchmark");
  assert.deepEqual([latest.figures, latest.replays, latest.cleanup], [{ medianForkMs: 16691.7, medianRestartMs: 54247.1, ratioOfMedians: 3.25, medianOfPairRatios: 3.25, pairsWonByFork: 6 }, { made: 108, asTheDiagnosis: 108 }, { removed: 455, left: 0 }]);
  const current = run(EVIDENCE, "benchmark", "live-v6-afd0b72-prepared-benchmark");
  assert.deepEqual([current.figures, current.replays, current.cleanup], [{ medianForkMs: 18459.6, medianRestartMs: 54803, ratioOfMedians: 2.97, medianOfPairRatios: 2.98, pairsWonByFork: 6 }, { made: 108, asTheDiagnosis: 108 }, { removed: 455, left: 0 }]);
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
  assert.match(WRITTEN["summary"]!, /`afd0b72` ran signed smoke checks,\n> the PostgreSQL diagnosis and the prepared-disk comparison/);
  assert.match(WRITTEN["runs"]!, /a run says nothing about a later version\*\*, the code beside this file included/);
  assert.match(WRITTEN["guest"]!, /That is no proof that it has no holes/);
  assert.match(WRITTEN["guest"]!, /What a version has not run on a cluster is not shown there by an earlier one/);
  assert.match(WRITTEN["prepared"]!, /One pair is not a timing comparison/);
});

test("nothing is public but numbers, run ids, and words that are written down here", () => {
  refuseUnfit("docs/evidence.json", TEXT, DIGESTS);
  const words = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === "string") words.add(value);
    else if (typeof value === "object" && value !== null) for (const each of Object.values(value)) visit(each);
  };
  visit({ runs: EVIDENCE.runs, guest: { ...EVIDENCE.guest, image: "" } });
  const known = new Set([...RUNS.flatMap(({ name, version, commit, image }) => [name, version, commit, image]), "smoke", "diagnosis", "benchmark", "memory", "disk", "isolation", "egress", "network", "checkout", "inventory", "payouts", "orders", "diagnosed", "measured", "inconclusive", "global-minimum", "1-minimal", "reproduces", "fixes", "does-not-fix", "regression", "fork", "restart", "made from the image for every start", "prepared once, and copied for both arms", "Trivy 0.77.0", ""]);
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
  assert.throws(() => projectEvidence(reports, { ...scan, Metadata: { RepoDigests: ["another"] } }), /the scan is of another image/);
});
