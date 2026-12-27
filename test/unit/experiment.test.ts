import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileEntry, manifestOf } from "../../src/core/manifest.ts";
import { loadCandidate, loadCandidates } from "../../src/experiment/candidate.ts";
import { eventStream, onTape, type ForkLabEvent } from "../../src/experiment/events.ts";
import { judgeCandidate, judgeControl, type ScenarioResult } from "../../src/experiment/verdict.ts";
import { checkoutSubject } from "../../src/subjects/checkout.ts";
import { CANDIDATES, temporary } from "../support/index.ts";

const result = (kind: ScenarioResult["kind"], outcome: ScenarioResult["outcome"]): ScenarioResult => ({
  id: `${kind}-${outcome}`,
  kind,
  title: "",
  outcome,
  checks: outcome === "error" ? [] : [{ id: "charges", pass: outcome === "pass", expected: 1, actual: outcome === "pass" ? 1 : 2 }],
  ...(outcome === "error" ? { error: "crashed" } : {}),
});

test("a candidate's verdict follows from its scenarios", () => {
  const verdict = (...results: ScenarioResult[]) => judgeCandidate(results).verdict;
  assert.equal(verdict(result("defect", "pass"), result("regression", "pass")), "accepted");
  assert.equal(verdict(result("defect", "pass"), result("regression", "fail")), "regression");
  assert.equal(verdict(result("defect", "fail"), result("regression", "pass")), "not-fixed");
  assert.equal(verdict(result("defect", "fail"), result("regression", "fail")), "not-fixed");
  assert.equal(verdict(result("defect", "pass"), result("regression", "error")), "invalid");
});

test("the control is sound only when every defect shows and nothing else is broken", () => {
  assert.deepEqual(judgeControl([result("defect", "fail"), result("regression", "pass")]), []);
  assert.match(judgeControl([result("defect", "pass"), result("regression", "pass")])[0]!, /not reproduced/);
  assert.match(judgeControl([result("defect", "fail"), result("regression", "fail")])[0]!, /already fails/);
  assert.match(judgeControl([result("defect", "error"), result("regression", "pass")])[0]!, /crashed/);
  assert.equal(judgeControl([]).length, 2);
});

test("events are numbered and say on every line that a mock is not live", () => {
  const events: ForkLabEvent[] = [];
  const info = { kind: "mock", label: "MOCK", live: false, capturesMemory: false } as const;
  const emit = eventStream({ runId: "r1", provider: info, now: () => new Date(0) }, [(event) => events.push(event)]);
  emit("source.provisioned", { machine: "m" });
  emit("candidate.judged", { verdict: "accepted", reasons: [] }, "fix");
  assert.deepEqual(events[1], {
    v: 1, seq: 2, at: "1970-01-01T00:00:00.000Z", runId: "r1", provider: "mock", live: false,
    type: "candidate.judged", branch: "fix", data: { verdict: "accepted", reasons: [] },
  });
  assert.equal(events[0]!.seq, 1);
  assert.equal("branch" in events[0]!, false);
});

test("an event that one sink cannot take reaches the others, and from then on the stream is known to have a hole", () => {
  const info = { kind: "mock", label: "MOCK", live: false, capturesMemory: false } as const;
  const kept: number[] = [];
  const full = (seq: number) => {
    if (seq === 2) throw new Error("ENOSPC");
  };
  const stream = () => eventStream({ runId: "r1", provider: info }, [({ seq }) => full(seq), ({ seq }) => kept.push(seq)]);
  const emit = stream();
  emit("source.provisioned", { machine: "m" });
  assert.throws(() => emit("source.provisioned", { machine: "m" }), /ENOSPC/);
  // The third could be written again. It does not make the second one come back.
  assert.throws(() => emit("source.provisioned", { machine: "m" }), /ENOSPC/);
  assert.deepEqual(kept, [1, 2, 3]);

  const tape = onTape(stream());
  tape.emit("source.provisioned", { machine: "m" });
  assert.deepEqual([tape.problem(), tape.signal.aborted], [null, false]);
  tape.emit("source.provisioned", { machine: "m" });
  assert.equal(tape.signal.aborted, true);
  assert.match(tape.problem()!, /not everything that happened could be written down.*ENOSPC/);
});

test("the three shipped candidates load, all declared as fixtures", async () => {
  const candidates = await loadCandidates(CANDIDATES);
  assert.deepEqual(candidates.map(({ id }) => id), ["dedupe-by-amount", "log-only", "root-cause"]);
  assert.ok(candidates.every(({ provenance }) => provenance.kind === "fixture"));
});

async function writeCandidate(t: TestContext, changes: Record<string, unknown> = {}): Promise<string> {
  const directory = join(await temporary(t), "fix");
  await mkdir(directory);
  await writeFile(join(directory, "a.mjs"), "export {};\n");
  const manifest = {
    id: "fix", title: "t", hypothesis: "h", provenance: { kind: "fixture", note: "n" },
    files: [{ path: "app/a.mjs", from: "a.mjs" }], ...changes,
  };
  await writeFile(join(directory, "candidate.json"), JSON.stringify(manifest));
  return directory;
}

test("an AI-generated candidate has to name its model, time and prompt", async (t) => {
  const provenance = { kind: "ai-generated", model: "some-model", generatedAt: "2026-12-26T00:00:00Z", promptSha256: "a".repeat(64) };
  assert.deepEqual((await loadCandidate(await writeCandidate(t, { provenance }))).provenance, provenance);
  for (const missing of ["model", "generatedAt", "promptSha256"]) {
    await assert.rejects(loadCandidate(await writeCandidate(t, { provenance: { ...provenance, [missing]: undefined } })), new RegExp(missing));
  }
});

test("candidates without provenance, or reaching outside their directory, are refused", async (t) => {
  await assert.rejects(loadCandidate(await writeCandidate(t, { provenance: undefined })), /provenance/);
  await assert.rejects(loadCandidate(await writeCandidate(t, { provenance: { kind: "human" } })), /must be "fixture" or "ai-generated"/);
  await assert.rejects(loadCandidate(await writeCandidate(t, { id: "other" })), /does not match its directory/);
  await assert.rejects(loadCandidate(await writeCandidate(t, { files: [] })), /at least one file/);
  await assert.rejects(loadCandidate(await writeCandidate(t, { files: [{ path: "../a", from: "a.mjs" }] })), /unsafe path/);
  await assert.rejects(loadCandidate(await writeCandidate(t, { files: [{ path: "app/a", from: "../../../../package.json" }] })), /unsafe path/);

  const linked = await writeCandidate(t, { files: [{ path: "app/a", from: "link/package.json" }] });
  await symlink("../../../..", join(linked, "link"));
  await assert.rejects(loadCandidate(linked), /is a symlink/);
});

test("the oracle refuses output it cannot trust, and judges output it can", async () => {
  const { oracle } = await checkoutSubject();
  const scenario = oracle.scenarios.find(({ id }) => id === "out-of-stock")!;
  const baseline = manifestOf(["state/gateway.json", "state/shop.json"].map((path) => fileEntry(path, Buffer.from(path))));
  const seen = {
    startedFrom: Object.fromEntries(baseline.entries.map((entry) => [entry.path, entry.sha256])),
    responses: ["rejected"], stock: { TEAPOT: 10 }, orders: [], charges: [],
  };
  const line = (value: unknown, nonce = "n1") => `FORKLAB-OBSERVATION ${nonce} ${JSON.stringify(value)}\n`;
  const judge = (stdout: string) => scenario.judge(stdout, { nonce: "n1", baseline });

  assert.ok(judge(`some log line\n${line(seen)}`).every((check) => check.pass));
  assert.deepEqual(judge(line({ ...seen, stock: { TEAPOT: 9 } })).filter((check) => !check.pass).map((check) => check.id), ["stock-of-TEAPOT"]);
  assert.throws(() => judge(""), /found 0/);
  assert.throws(() => judge(line(seen, "other")), /found 0/);
  assert.throws(() => judge(line(seen) + line(seen)), /found 2/);
  assert.throws(() => judge("FORKLAB-OBSERVATION n1 {"), /not valid JSON/);
  assert.throws(() => judge(line({ ...seen, charges: [{ customer: "customer-f" }] })), /expected shape/);
  assert.throws(() => judge(line({ ...seen, startedFrom: { ...seen.startedFrom, "state/shop.json": "0" } })), /not the captured state/);
});

test("what enters a branch gives away no expectations", async () => {
  const { oracle, incident } = await checkoutSubject();
  for (const step of [incident, ...oracle.scenarios]) {
    assert.deepEqual(Object.keys(JSON.parse(step.input("n"))).sort(), ["nonce", "persist", "requests"]);
  }
});
