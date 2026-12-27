// Counts the claims of three recorded diagnoses again, from their single replays. It needs Node 22 and nothing else:
//
//   node recount.mjs
//
// It reads the files beside it, opens no connection and writes nothing. None of the code that made the reports is used here.
// What it can show: that the rows of a copy add up to what the copy claims. What it cannot: that the rows are true, that nothing
// was left out before the copy was written, or that a cluster made them. No copy is signed, neither by us nor by Virtax.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

const SEARCH = ["baseline", "confirm", "reduce", "recheck", "exact"], TESTS = ["witness", "recorded", "ordinary", "cleanRoom"];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const grouped = (rows, keyOf) => rows.reduce((all, row) => all.set(keyOf(row), [...(all.get(keyOf(row)) ?? []), row]), new Map());

/** Counts one copy again. `problems` is empty when all that it claims follows from its rows. */
export function recount(copy) {
  const problems = [], need = (what, holds) => { if (holds !== true) problems.push(what); return holds === true; };
  const { settings, trace, search, replays: rows, interventions, unrepaired, freshStart } = copy;
  const times = settings.confirmRuns, events = trace.events.map(({ id }) => id), deps = new Map(trace.events.map(({ id, deps }) => [id, deps])), witness = search.witness;
  need("a strict diagnosis asks for at least two replays that agree", copy.schema === "rewind.public-diagnosis/1" && settings.confidence === "strict" && settings.exact === true && Number.isInteger(times) && times >= 2);
  need("the trace is one that was searched whole", events.length <= 20 && new Set(events).size === events.length && Array.isArray(witness) && witness.every((id) => events.includes(id)));
  if (problems.length > 0) return { problems };

  // Every row: numbered, with an answer, and on a branch that no other row was on.
  // Several ran at once and stand in the order in which they ended. A number that is missing or there twice is a row that is.
  need("the replays are numbered from 1 on, and none is missing or there twice", same(rows.map(({ run }) => run).sort((a, b) => a - b), rows.map((_, index) => index + 1)));
  need("every replay has an answer", rows.every(({ verdict, observation }) => ["reproduces", "clean", "other-failure", "invalid"].includes(verdict) && Number.isInteger(observation)));
  const branches = new Set(rows.map(({ branch }) => branch));
  need("every replay had a branch of its own", !branches.has(null) && !branches.has(undefined) && branches.size === rows.length);
  /** Whether these rows are enough, and alike in all that the copy says of them. */
  const agree = (some, fields) => some !== undefined && some.length >= times && some.every((row) => fields.every((field) => same(row[field], some[0][field])));

  // The search. A row says which events were left out, so what it played is the rest.
  const played = grouped(rows.filter(({ purpose }) => SEARCH.includes(purpose)), ({ removed }) => events.filter((id) => !removed.includes(id)).join(" "));
  for (const [events_, some] of played) need(`replays of [${events_}] contradict each other`, some.length < 2 || agree(some.length < times ? [...some, some[0]] : some, ["verdict", "observation"]));
  const verdictOf = (ids) => { const some = played.get(ids.join(" ")); return agree(some, ["verdict", "observation"]) && some.every(({ startedAsCaptured }) => startedAsCaptured === true) ? some[0].verdict : null; };
  need("nothing at all is clean", verdictOf([]) === "clean");
  need("the whole recording fails", verdictOf(events) === "reproduces");
  need(`the witness [${witness.join(" ")}] fails`, verdictOf(events.filter((id) => witness.includes(id))) === "reproduces");
  // Every selection shorter than the witness that can happen: none has an event without the ones that it depends on.
  const shorter = { possible: 0, ruledOut: 0, replays: 0 };
  for (let bits = 0; bits < 2 ** events.length; bits++) {
    const chosen = events.filter((_, index) => (bits >> index) & 1);
    if (chosen.length >= witness.length || !chosen.every((id) => deps.get(id).every((on) => chosen.includes(on)))) continue;
    shorter.possible++;
    const verdict = verdictOf(chosen);
    if (need(`[${chosen.join(" ")}] is ruled out by ${times} replays that agree`, verdict !== null && verdict !== "reproduces")) { shorter.ruledOut++; shorter.replays += played.get(chosen.join(" ")).length; }
  }
  need("the claim is the one that this shows", copy.claim === "global-minimum" && copy.outcome === "diagnosed" && search.exact?.globalMinimum === true && search.exact.evaluated === shorter.possible);

  // The tests of the repairs, without a repair, and on a fresh start. These rows do not say which events they played: only that they are alike.
  const rehearsed = grouped(rows.filter(({ purpose }) => !SEARCH.includes(purpose)), ({ purpose, rehearsal }) => [purpose, rehearsal?.repair ?? "", rehearsal?.test].join("/"));
  const tests = { asked: 0, shown: 0, replays: 0 }, told = new Set();
  const shownBy = (key, stated) => {
    const some = rehearsed.get(key); told.add(key); tests.asked++;
    if (!need(`${key}: ${times} replays that agree`, agree(some, ["verdict", "reason", "observation", "broken", "startedAsCaptured", "rehearsal"]))) return null;
    tests.shown++; tests.replays += some.length;
    const { verdict, reason, rehearsal: { failedChecks, skipped } } = some[0];
    const right = key.startsWith("reset/")
      ? stated.verdict === verdict && stated.reason === reason && (stated.skipped === undefined || same(stated.skipped, skipped))
      : stated.gaveAnAnswer === true && stated.pass === (failedChecks.length === 0) && stated.reproduces === (verdict === "reproduces") && same(stated.failedChecks, failedChecks) && same(stated.skipped, skipped);
    need(`${key}: what is said of it is what its replays show`, right && stated.runs === some.length);
    return { pass: failedChecks?.length === 0, reproduces: verdict === "reproduces" };
  };
  for (const test of ["strict", "lenient", "recorded"]) shownBy(`reset//${test}`, freshStart[test]);
  const [broken, business, anew] = ["witness", "ordinary", "cleanRoom"].map((test) => shownBy(`control//${test}`, unrepaired[test]));
  need("without a repair, the tests fail and pass where they should", unrepaired.sound === true && broken?.pass === false && broken.reproduces && business?.pass === true && anew?.pass === false);
  const verdicts = {};
  for (const repair of interventions) {
    const [w, r, o, c] = TESTS.map((test) => shownBy(`intervention/${repair.id}/${test}`, repair[test]));
    verdicts[repair.id] = [w, r, o, c].includes(null) ? "inconclusive" : w.reproduces || r.reproduces ? "does-not-fix" : !w.pass || !r.pass || !o.pass ? "regression" : c.pass ? "fixes" : "does-not-fix";
    need(`the repair ${repair.id} is "${repair.verdict}"`, verdicts[repair.id] === repair.verdict && repair.verdict !== "inconclusive");
  }
  need("each repair stands there once", Object.keys(verdicts).length === interventions.length);
  need("every replay belongs to something that is claimed", [...rehearsed.keys()].every((key) => told.has(key)));

  // What the copy says of its branches as a whole. The marks themselves are private, so their number is only repeated here.
  const captured = rows.filter(({ startedAsCaptured }) => startedAsCaptured === true).length, { continuity } = copy.branches;
  need("the sums of the branches are those of the rows", copy.branches.replays === rows.length && copy.branches.startedAsCaptured === captured && continuity?.forks === captured && continuity.same === captured && copy.branches.left === 0);
  return { problems, replays: rows.length, branches: branches.size, events: events.length, witness, shorter, tests, verdicts, captured };
}

/** Holds the files of a pack to its manifest: these files and no other, byte for byte. */
export function openPack(directory) {
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  const refuse = (why) => { throw new Error(`refused: ${why}`); };
  if (manifest.schema !== "rewind.judge-pack/1" || !Array.isArray(manifest.files) || manifest.files.length === 0) refuse("manifest.json is none");
  const names = manifest.files.map(({ file }) => file);
  if (names.some((name) => !/^[a-z0-9-]+\.json$/.test(name)) || new Set(names).size !== names.length) refuse("manifest.json names other files than it may");
  const others = readdirSync(directory).filter((name) => name.endsWith(".json") && name !== "manifest.json" && !names.includes(name));
  if (others.length > 0) refuse(`${others.join(", ")} is not in the manifest`);
  return manifest.files.map((entry) => {
    const bytes = readFileSync(join(directory, entry.file)), found = createHash("sha256").update(bytes).digest("hex");
    if (bytes.length !== entry.bytes || found !== entry.sha256) refuse(`${entry.file} is not the file that the manifest names. It has ${bytes.length} bytes and SHA-256 ${found}`);
    const copy = JSON.parse(bytes.toString("utf8"));
    if (copy.source.runId !== entry.runId || copy.source.digest !== entry.privateReportDigest || copy.incident.id !== entry.incident) refuse(`${entry.file} is of another run than the manifest says`);
    return { entry, copy };
  });
}

function main(directory) {
  let bad = 0;
  for (const { entry, copy } of openPack(directory)) {
    const it = recount(copy);
    console.log(`\n${entry.file}   ${entry.incident}, run ${entry.runId}\n  file       ${entry.bytes} bytes, SHA-256 ${entry.sha256}`);
    if (it.shorter !== undefined) {
      console.log(`  replays    ${it.replays}, on ${it.branches} branches, none used twice. ${it.captured} say that they began at the captured moment`);
      console.log(`  cause      ${it.events} events to ${it.witness.length}: ${it.witness.join(" ")}`);
      console.log(`  shorter    ${it.shorter.ruledOut} of ${it.shorter.possible} ruled out, by ${it.shorter.replays} replays that agree`);
      console.log(`  tests      ${it.tests.shown} of ${it.tests.asked} confirmed, by ${it.tests.replays} replays that agree`);
      for (const [repair, verdict] of Object.entries(it.verdicts)) console.log(`             ${verdict.padEnd(13)} ${repair}`);
    }
    console.log(it.problems.length === 0 ? "  ADDS UP    all that is claimed follows from the rows" : `  DOES NOT ADD UP\n${it.problems.slice(0, 12).map((what) => `    - ${what}`).join("\n")}`);
    if (it.problems.length > 0) bad++;
  }
  console.log("\nThat the rows add up is no proof that they are true. See README.md for what this cannot show.");
  return bad === 0 ? 0 : 1;
}

// By its name, and not by its whole path: that can be written in more ways than one, and then nothing would be counted without a word.
if (basename(process.argv[1] ?? "") === "recount.mjs") {
  try { process.exitCode = main(process.argv[2] ?? import.meta.dirname); } catch (error) { console.error(error.message); process.exitCode = 2; }
}
