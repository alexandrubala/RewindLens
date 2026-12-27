// What is printed: a report, a trace or a cluster can hold characters that a terminal obeys, and none of them may reach it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { benchmark } from "../../src/benchmark/benchmark.ts";
import { formatBenchmark, sealBenchmark, type BenchmarkReport } from "../../src/benchmark/report.ts";
import { counterfactualTable, formatDiagnosis, isIntact, sealDiagnosis, type DiagnosisReport } from "../../src/causal/report.ts";
import { formatReproduction } from "../../src/causal/reproduction.ts";
import { formatReport, seal, type ReportBody } from "../../src/experiment/report.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { formatSmoke, type SmokeEvidence } from "../../src/live/smoke.ts";
import { formatLabelled } from "../../src/providers/leftovers.ts";
import { ROOT } from "../support/index.ts";
import { diagnosisOf, inProcess, RUN } from "../support/page.ts";

/** Clears the screen, sets the title, rings, goes back to the start of the line, turns the text around, and hides letters. */
const HOSTILE = "\u001b[2J\u001b]0;owned\u0007\r\u009b31m\u202e\u2066\u200b\u061c\u{e0041}\u007f\u0000";
/** And begins a line that looks like one of ours. */
const FORGED = `${HOSTILE}\nOutcome      DIAGNOSED`;
const OBEYED = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|\udb40[\udc00-\udc7f]/;

/** A copy in which every text ends in something hostile, but for the few that the format looks at. */
function hostile<Value>(value: Value, keep: (key: string, text: string) => boolean = () => false): Value {
  const walk = (each: unknown, key: string): unknown => {
    if (typeof each === "string") return keep(key, each) ? each : `${each}${FORGED}`;
    if (Array.isArray(each)) return each.map((item) => walk(item, key));
    if (typeof each === "object" && each !== null) return Object.fromEntries(Object.entries(each).map(([name, inner]) => [name, walk(inner, name)]));
    return each;
  };
  return walk(value, "") as Value;
}

let diagnosis: DiagnosisReport;
let measured: BenchmarkReport;
before(async () => {
  diagnosis = await diagnosisOf("checkout");
  const { body, evidence } = await benchmark({
    source: { info: diagnosis.body.provider, forks: "rebuilt", open: inProcess }, incident: incidentOf("payouts"), trace: readTrace(tracePath("payouts")),
    workloads: [0], pairs: 1, parallel: 2, maxMs: 60_000, execTimeoutMs: 20_000, emit: () => {},
  });
  measured = sealBenchmark(RUN, body, evidence);
});

/** What a format looks a thing up by, and what it takes for one of its own words. */
const KEPT = new Set(["id", "kept", "removed", "witness", "verdict", "outcome", "claim", "forks", "purpose", "kind", "arm", "fullTrace", "skipped", "proves", "moment", "type"]);
const kept = (key: string) => KEPT.has(key);

const REPORT: ReportBody = {
  schema: "forklab.report/1", provider: { kind: "mock", label: "MOCK", live: false }, subject: { id: "checkout", synthetic: true }, baseline: { fingerprint: "ab" }, control: null,
  candidates: [{ id: "one", title: "one", hypothesis: "", provenance: { kind: "fixture", note: "" }, verdict: "rejected", reasons: ["it failed"], scenarios: [] }],
  accepted: [], outcome: "none-accepted", problems: ["something"],
} as unknown as ReportBody;

describe("text for a terminal", () => {
  test("no format lets a report steer the terminal, or add a line of its own", () => {
    const formats: [string, string, string][] = [
      ["a diagnosis", formatDiagnosis(diagnosis), formatDiagnosis(hostile(diagnosis, kept))],
      ["its table", counterfactualTable(diagnosis), counterfactualTable(hostile(diagnosis, kept))],
      ["a reproduction", formatReproduction(diagnosis), formatReproduction(hostile(diagnosis, kept))],
      ["a benchmark", formatBenchmark(measured), formatBenchmark(hostile(measured, kept))],
      ["a run", formatReport(seal(REPORT, RUN)), formatReport(hostile(seal(REPORT, RUN), kept))],
    ];
    for (const [what, honest, text] of formats) {
      assert.ok(text.includes("owned"), `${what} shows nothing of what was put in it`);
      assert.doesNotMatch(text, OBEYED, what);
      assert.equal(text.split("\n").length, honest.split("\n").length, `${what} has lines that nobody wrote`);
      assert.match(text, /\\u001b\[2J/, `${what} does not show what was there`);
    }
  });

  test("neither does what a cluster answers", () => {
    const listed = formatLabelled([{ run: `r${FORGED}`, type: "disk", id: `d${FORGED}`, name: `n${FORGED}`, state: `s${FORGED}` }], "the cluster", "forklab-run");
    assert.doesNotMatch(listed, OBEYED);
    assert.equal(listed.split("\n").length, 3);
    const smoke = {
      digest: "0", body: {
        schema: "forklab.smoke/2", cluster: { live: true, build: `b${FORGED}` }, run: { label: "l" }, image: "i", imageDigest: null, proofs: {}, checks: [], probes: [], timings: [],
        resources: [{ type: "disk", id: "d", name: `n${FORGED}` }], cleanup: { removed: [], left: [] }, error: `e${FORGED}`, outcome: "failed",
      },
    } as unknown as SmokeEvidence;
    // The areas of a smoke test are its own words.
    (smoke.body as { proofs: object }).proofs = new Proxy({}, { get: () => "failed" });
    assert.doesNotMatch(formatSmoke(smoke), OBEYED);
    assert.equal(formatSmoke(smoke).match(/^Outcome/gm)!.length, 1);
  });

  test("ordinary text is printed as it is, in any language", async () => {
    const { oneLine, visible } = await import("../../src/core/visible.ts");
    const ordinary = "Înghețată, żółć, 東京, עברית, العربية, 🙂 👩‍💻\tand a\nsecond line".replaceAll("\u200d", "");
    assert.equal(visible(ordinary), ordinary);
    assert.equal(oneLine("a\nb"), "a\\nb");
    assert.equal(visible("\u001b\u{e0041}"), "\\u001b\\udb40\\udc41");
  });

  test("a report keeps every character, and so does the stream of events", async () => {
    const { visible } = await import("../../src/core/visible.ts");
    const { body, evidence } = hostile(diagnosis, kept);
    const sealed = JSON.parse(JSON.stringify(sealDiagnosis(RUN, body, evidence))) as DiagnosisReport;
    const text = JSON.stringify(sealed);
    formatDiagnosis(sealed);
    assert.ok(isIntact(sealed));
    assert.equal(JSON.stringify(sealed), text);
    assert.doesNotMatch(visible(text), OBEYED);
    assert.deepEqual(JSON.parse(visible(text)), sealed);
  });

  test("the command prints a file's own words, and the names of files, in a way that can be read", async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "rewindlens-terminal-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const live = sealDiagnosis(RUN, { ...diagnosis.body, provider: { ...diagnosis.body.provider, kind: "virtax", label: `Virtax${FORGED}`, live: true } }, diagnosis.evidence);
    const odd = join(directory, `odd${HOSTILE.replaceAll("\u0000", "")}.json`);
    await Promise.all([writeFile(join(directory, "diagnosis.json"), JSON.stringify(live)), writeFile(odd, JSON.stringify({ schema: FORGED }))]);
    const cli = (...args: string[]) =>
      new Promise<{ code: number; output: string }>((resolve) =>
        execFile(process.execPath, [join(ROOT, "src/cli.ts"), ...args], { cwd: directory }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), output: stdout + stderr })));
    const [verified, refused, missing] = await Promise.all([cli("verify", directory), cli("verify", odd), cli("verify", `${directory}/${HOSTILE.replaceAll("\u0000", "")}`)]);
    assert.deepEqual([verified.code, refused.code, missing.code], [3, 2, 2]);
    for (const { output } of [verified, refused, missing]) {
      assert.doesNotMatch(output, OBEYED);
      assert.match(output, /\\u001b\[2J/);
    }
    assert.doesNotMatch(verified.output, /^Outcome/m);
  });
});
