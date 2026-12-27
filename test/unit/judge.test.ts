import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { sha256 } from "../../src/core/canonical.ts";
import type { SmokeEvidence } from "../../src/live/smoke.ts";
import { publicationOf } from "../../src/evidence/publication.ts";
import { projectionIn } from "../../scripts/demo/publish.ts";
import { Refused } from "../../scripts/evidence/projection.ts";
import { COPIES, copyOf, manifestOf, needPinned, PACK } from "../../scripts/judge/pack.ts";
import { holdsFrom } from "../support/made-up-orders.ts";

// A copy is changed here in ways that its type forbids.
type Any = any;
const ROOT = resolve(import.meta.dirname, "../.."), DIRECTORY = join(ROOT, PACK);
const { recount, openPack } = (await import(pathToFileURL(join(DIRECTORY, "recount.mjs")).href)) as { recount: (copy: Any) => Any; openPack: (directory: string) => Any[] };
const read = (file: string) => JSON.parse(readFileSync(join(DIRECTORY, file), "utf8"));
const PUBLISHED = projectionIn(readFileSync(join(ROOT, "docs/index.html"), "utf8"));

describe("the pack for judges", () => {
  const directories: string[] = [];
  after(() => {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  });
  /** The pack once more, in a directory of its own. */
  const packed = () => {
    const directory = mkdtempSync(join(tmpdir(), "rewind-judge-"));
    directories.push(directory);
    cpSync(DIRECTORY, directory, { recursive: true });
    return directory;
  };
  const says = (file: string, change: (copy: Any) => void): readonly string[] => {
    const copy = read(file);
    change(copy);
    return recount(copy).problems;
  };
  /** The two rows of a selection that the search played, by the events that were kept. */
  const rowsOf = (copy: Any, kept: readonly string[]): Any[] => copy.replays.filter(({ purpose, removed }: Any) => ["baseline", "confirm", "reduce", "recheck", "exact"].includes(purpose) && removed.length === copy.trace.events.length - kept.length && kept.every((id) => !removed.includes(id)));

  test("holds the three copies that were read, byte for byte, and nothing beside them", () => {
    assert.deepEqual(readdirSync(DIRECTORY).sort(), ["README.md", "holds.json", "manifest.json", "orders-1.json", "orders-2.json", "recount.mjs"]);
    const files = new Map(COPIES.map(({ file }) => [file, readFileSync(join(DIRECTORY, file), "utf8")]));
    for (const each of COPIES) needPinned(each, files.get(each.file)!);
    assert.equal(readFileSync(join(DIRECTORY, "manifest.json"), "utf8"), manifestOf(files));
    const guide = readFileSync(join(ROOT, "guides/review.md"), "utf8");
    for (const { sha256: digest } of COPIES) assert.ok(guide.includes(digest), "a digest that stands only beside its file shows no change of both");
  });

  test("counts what the page and the documentation say of the same three runs", () => {
    const [first, second, held] = COPIES.map(({ file }) => ({ file, ...recount(read(file)) }));
    for (const { file, problems } of [first, second, held]) assert.deepEqual(problems, [], file);
    const said = (id: string, { continuity }: { continuity: { same: number } | null }) => {
      const it = PUBLISHED.incidents.find((each) => each.id === id)!;
      return { replays: it.replays.total, branches: it.replays.total, events: it.events.length, witness: it.witness, shorter: { possible: it.shorter.possible, ruledOut: it.shorter.replayed, replays: it.shorter.possible * it.confirmations! }, tests: it.rehearsals, verdicts: Object.fromEntries(it.repairs.map(({ id, verdict }) => [id, verdict])), captured: continuity!.same };
    };
    const counted = ({ replays, branches, events, witness, shorter, tests, verdicts, captured }: Any) => ({ replays, branches, events, witness, shorter, tests, verdicts, captured });
    assert.deepEqual(counted(first), said("orders", PUBLISHED.postgres));
    assert.deepEqual(counted(second), counted(first));
    assert.deepEqual(counted(held), said("holds", PUBLISHED.holds));
    assert.deepEqual([first, held].map(({ shorter, tests }) => [shorter, tests]), [[{ possible: 70, ruledOut: 70, replays: 140 }, { asked: 22, shown: 22, replays: 44 }], [{ possible: 49, ruledOut: 49, replays: 98 }, { asked: 26, shown: 26, replays: 52 }]]);
    // Two runs and not one twice.
    const [one, two] = [read("orders-1.json"), read("orders-2.json")];
    assert.equal(one.source.digest, two.source.digest);
    assert.notEqual(one.source.runId, two.source.runId);
    assert.notDeepEqual(one.replays.map(({ ms }: Any) => ms), two.replays.map(({ ms }: Any) => ms));
  });

  test("a shorter selection that lost one of its replays is not ruled out, also when the rows are numbered anew", () => {
    const lose = (copy: Any) => copy.replays.splice(copy.replays.indexOf(rowsOf(copy, ["p06", "p11"])[1]), 1);
    assert.ok(says("orders-1.json", lose).includes("[p06 p11] is ruled out by 2 replays that agree"));
    const quietly = says("orders-1.json", (copy) => {
      lose(copy);
      copy.replays.forEach((row: Any, index: number) => (row.run = index + 1));
      Object.assign(copy.branches, { replays: 199, startedAsCaptured: 183, continuity: { marks: 17, forks: 183, same: 183 } });
    });
    assert.deepEqual(quietly, ["[p06 p11] is ruled out by 2 replays that agree"]);
    // The same row a second time in the place of the lost one was on a branch that is taken.
    const twice = says("orders-1.json", (copy) => {
      const [one, other] = rowsOf(copy, ["p06", "p11"]);
      copy.replays[copy.replays.indexOf(other)] = { ...one, run: other.run };
    });
    assert.deepEqual(twice, ["every replay had a branch of its own"]);
  });

  test("a branch that two replays share, or a replay without one, is found", () => {
    for (const branch of [1, null, undefined]) assert.deepEqual(says("holds.json", (copy) => (copy.replays[40].branch = branch)), ["every replay had a branch of its own"], String(branch));
  });

  test("replays of the same that observed something else, or came to another verdict, show nothing", () => {
    for (const change of [{ observation: 999 }, { verdict: "other-failure" }, { verdict: "reproduces" }]) {
      const problems = says("holds.json", (copy) => Object.assign(rowsOf(copy, ["h05", "h07"])[1], change));
      assert.ok(problems.includes("replays of [h05 h07] contradict each other") && problems.includes("[h05 h07] is ruled out by 2 replays that agree"), JSON.stringify(change));
    }
    // Both of them: they agree, and what they say is that a shorter one fails.
    assert.ok(says("holds.json", (copy) => rowsOf(copy, ["h05", "h07"]).forEach((row) => (row.verdict = "reproduces"))).includes("[h05 h07] is ruled out by 2 replays that agree"));
    assert.ok(says("holds.json", (copy) => (rowsOf(copy, ["h05", "h07"])[1].startedAsCaptured = false)).includes("[h05 h07] is ruled out by 2 replays that agree"));
    assert.ok(says("orders-1.json", (copy) => (copy.replays.find(({ rehearsal }: Any) => rehearsal?.repair === "guarded-update").observation = 999)).some((what) => what.startsWith("intervention/guarded-update/")));
  });

  test("a repair that is called good against its replays is found, however much of the copy is changed with it", () => {
    const only = says("orders-1.json", (copy) => (copy.interventions.find(({ id }: Any) => id === "lock-on-read").verdict = "fixes"));
    assert.deepEqual(only, ['the repair lock-on-read is "fixes"']);
    const more = says("orders-1.json", (copy) => {
      const lock = copy.interventions.find(({ id }: Any) => id === "lock-on-read");
      lock.verdict = "fixes";
      for (const name of ["witness", "recorded"]) Object.assign(lock[name], { pass: true, reproduces: false, failedChecks: [] });
    });
    assert.ok(more.includes("intervention/lock-on-read/witness: what is said of it is what its replays show") && more.includes('the repair lock-on-read is "fixes"'));
    // One without its replays, one twice, and replays of one that nothing is said of.
    assert.ok(says("holds.json", (copy) => (copy.replays = copy.replays.filter(({ rehearsal }: Any) => !(rehearsal?.repair === "wait-a-little" && rehearsal.test === "witness")))).includes("intervention/wait-a-little/witness: 2 replays that agree"));
    assert.ok(says("holds.json", (copy) => copy.interventions.push(copy.interventions[0])).includes("each repair stands there once"));
    assert.ok(says("holds.json", (copy) => copy.interventions.pop()).includes("every replay belongs to something that is claimed"));
  });

  test("a control that passes, a weaker rule, a witness that is no shortest one, and sums that do not add up are found", () => {
    const changes: readonly [string, (copy: Any) => void][] = [
      ["without a repair, the tests fail and pass where they should", (copy) => (copy.unrepaired.sound = false)],
      ["a strict diagnosis asks for at least two replays that agree", (copy) => (copy.settings.confirmRuns = 1)],
      ["a strict diagnosis asks for at least two replays that agree", (copy) => delete copy.settings.confidence],
      ["the witness [h05 h07 h11 h12] fails", (copy) => (copy.search.witness = ["h05", "h07", "h11", "h12"], copy.replays.filter(({ removed }: Any) => removed.length === 10).forEach((row: Any) => (row.verdict = "clean")))],
      ["the claim is the one that this shows", (copy) => (copy.search.exact.evaluated = 48)],
      ["the sums of the branches are those of the rows", (copy) => (copy.branches.continuity.same = 151)],
      ["the replays are numbered from 1 on, and none is missing or there twice", (copy) => (copy.replays[7].run = 3)],
      ["every replay has an answer", (copy) => (copy.replays[7].verdict = "inconclusive")],
    ];
    for (const [problem, change] of changes) assert.ok(says("holds.json", change).includes(problem), problem);
  });

  test("a file that is not the one of the manifest is refused, and so is a manifest that names another", async () => {
    const run = async (directory: string) => promisify(execFile)(process.execPath, [join(directory, "recount.mjs")]).then(({ stdout }) => ({ code: 0, said: stdout }), ({ code, stdout, stderr }) => ({ code, said: stdout + stderr }));
    const whole = await run(packed());
    assert.equal(whole.code, 0, whole.said);
    assert.equal(whole.said.match(/ADDS UP {4}/g)?.length, 3);
    assert.match(whole.said, /70 of 70 ruled out, by 140 replays[^]*22 of 22 confirmed, by 44 replays[^]*49 of 49 ruled out, by 98 replays[^]*26 of 26 confirmed, by 52 replays[^]*no proof that they are true/);

    const edit = (directory: string, name: string, change: (value: Any) => void) => {
      const value = JSON.parse(readFileSync(join(directory, name), "utf8"));
      change(value);
      writeFileSync(join(directory, name), `${JSON.stringify(value, null, 2)}\n`);
    };
    const changes: readonly [RegExp, (directory: string) => void][] = [
      [/holds\.json is not the file that the manifest names/, (directory) => edit(directory, "manifest.json", ({ files }) => (files[2].sha256 = "0".repeat(64)))],
      [/orders-1\.json is not the file that the manifest names/, (directory) => edit(directory, "orders-1.json", (copy) => (copy.source.durationMs += 1))],
      [/orders-1\.json is of another run than the manifest says/, (directory) => edit(directory, "manifest.json", ({ files }) => (files[0].runId = files[1].runId))],
      [/more\.json is not in the manifest/, (directory) => cpSync(join(directory, "holds.json"), join(directory, "more.json"))],
      [/names other files than it may/, (directory) => edit(directory, "manifest.json", ({ files }) => (files[0].file = "../holds.json"))],
      [/manifest\.json is none/, (directory) => edit(directory, "manifest.json", (manifest) => (manifest.files = []))],
    ];
    for (const [why, change] of changes) {
      const directory = packed();
      change(directory);
      assert.throws(() => openPack(directory), why);
      const { code, said } = await run(directory);
      assert.equal(code, 2, String(why));
      assert.match(said, why);
    }

    // A copy that was changed together with its manifest gets as far as the recount, and no further. Its digest is another one than in the guide.
    const directory = packed();
    edit(directory, "holds.json", (copy) => (copy.interventions[2].verdict = "fixes"));
    const bytes = readFileSync(join(directory, "holds.json"), "utf8");
    edit(directory, "manifest.json", ({ files }) => Object.assign(files[2], { bytes: Buffer.byteLength(bytes), sha256: sha256(bytes) }));
    const { code, said } = await run(directory);
    assert.equal(code, 1);
    assert.match(said, /DOES NOT ADD UP\n {4}- the repair wait-a-little is "fixes"/);
    assert.throws(() => needPinned(COPIES[2], bytes), Refused);
  });

  test("the recount runs with nothing but its own directory, and takes nothing from this program", async () => {
    // Without a symbolic link on the way, which the permission to read would have to cover as well. The test before this one has one, where the system has.
    const directory = realpathSync(packed());
    const source = readFileSync(join(directory, "recount.mjs"), "utf8");
    assert.deepEqual([...source.matchAll(/^import .* from "([^"]+)";$/gm)].map(([, from]) => from), ["node:crypto", "node:fs", "node:path"]);
    assert.doesNotMatch(source, /\bfetch\(|import\(|writeFile/);
    const { stdout } = await promisify(execFile)(process.execPath, ["--permission", `--allow-fs-read=${directory}/*`, join(directory, "recount.mjs")], { cwd: directory });
    assert.equal(stdout.match(/ADDS UP {4}/g)?.length, 3);
  });

  test("the builder has no way around the filter: words that nobody has read, a changed report and a claim without its replays are not written", () => {
    const run = { id: "20260101T000000Z-00000001", startedAt: "2026-01-01T00:00:00.000Z", durationMs: 1, maxParallel: 4, node: "v22", platform: "test" };
    const ids = { machine: "mch_0badc0de0badc0de", disk: "dsk_0badc0de0badc0de", instance: "0badc0de-0bad-4bad-8bad-0badc0de0bad" };
    const again = (change: (report: Any) => void = () => {}) => holdsFrom(PUBLISHED, { smoke: {} as SmokeEvidence, run, ids }, change);
    const report = again();
    // It is made up, and has words of its own. So it is not let out, although its copy names no machine.
    const held = (error: unknown) => error instanceof Refused && /holds this report back: \d+ places/.test(error.message);
    assert.throws(() => copyOf(report), held);
    const text = `${JSON.stringify(publicationOf(report), null, 2)}\n`;
    for (const name of Object.values(ids)) assert.ok(JSON.stringify(report).includes(name) && !text.includes(name), name);
    assert.throws(() => copyOf(again(({ body }) => (body.incident.title = "The shop of a real customer"))), (error) => held(error) && !(error as Error).message.includes("customer"));
    assert.throws(() => copyOf({ ...report, body: { ...report.body, claim: "1-minimal" } }), /does not match its digests/);
    assert.throws(() => copyOf(again(({ evidence }) => evidence.counterfactuals.pop())), /claims what its own replays do not show/);
    // What is written is one of the three that were read, and no other copy, however clean it is.
    const written = readFileSync(join(DIRECTORY, "holds.json"), "utf8");
    for (const other of [text, written.replace('"seed": 1', '"seed": 2')]) assert.throws(() => needPinned(COPIES[2], other), /other bytes than the copy that was read/);
  });
});
