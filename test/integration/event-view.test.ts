// What of an application's own words gets into the log, into what --json prints, and into what is published. Every token, address and
// number here is made up. The unknown token has no form that anything could know it by, so only what is allowed can keep it out.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { diagnose } from "../../src/causal/diagnosis.ts";
import type { Lab } from "../../src/causal/lab.ts";
import { quoted, withoutForeign } from "../../src/core/foreign.ts";
import { benchmark } from "../../src/benchmark/benchmark.ts";
import { eventView } from "../../src/experiment/event-view.ts";
import { eventStream, type EventData, type EventType, type ForkLabEvent } from "../../src/experiment/events.ts";
import { isRawLog, rawLog } from "../../src/experiment/raw-log.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { CANDIDATES, ROOT, temporary } from "../support/index.ts";
import { inProcess } from "../support/page.ts";

const UNKNOWN = "plum-otter-Vx7qLm2Rz9";
const KNOWN = `ghp_${"A1b2C3d4E5".repeat(4)}`;
const SOMEBODY = "maria.popescu@posta-noastra.ro";
const CNP = "2900101410011";
const CANARIES = [UNKNOWN, KNOWN, SOMEBODY];
const holds = (text: string) => CANARIES.filter((canary) => text.includes(canary));
const event = <Type extends EventType>(type: Type, data: unknown, branch?: string) =>
  ({ v: 1, seq: 1, at: "2026-01-01T00:00:00.000Z", runId: "r", provider: "mock", live: false, type, ...(branch === undefined ? {} : { branch }), data }) as unknown as ForkLabEvent;
const shown = (type: EventType, data: unknown) => eventView(event(type, data)).data as any;

describe("an event in the log", () => {
  const ROW: EventData["counterfactual.finished"] = {
    run: 1, purpose: "control", removed: [], kept: ["e01"], verdict: "clean", reason: null, broken: [], seed: 1, branch: { name: "b", id: "m-1", disk: null }, instance: "0".repeat(64), startedAsCaptured: true,
    fingerprint: "f".repeat(64), ms: { fork: 1, replay: 2.5, release: null }, cleanup: { removed: ["m-1"], left: [] },
  };

  test("stays as it is where this program says all of it", () => {
    const check = { id: "one", pass: false, expected: { a: ["x", 1] }, actual: 3 };
    for (const [type, data] of [
      ["counterfactual.finished", ROW], ["cleanup.finished", { removed: ["a"], left: [{ id: "b", why: "it is held" }] }], ["run.failed", { message: "the time is up" }],
      ["scenario.finished", { result: { id: "s", kind: "defect", title: "A title", outcome: "fail", checks: [check] }, durationMs: 3, stderr: "" }],
      ["call.problem", { stage: "fork-a.machine.create", outcome: "refused", class: "missing", code: null, attempts: 2, ms: 9, message: 'no point "p-1"' }],
    ] as const) assert.deepEqual(shown(type, data), data, type);
  });

  test("has none of an application's words, wherever it puts them, and says how many there were", () => {
    const text = `it says ${UNKNOWN} and more`;
    const reasons = [`the replay in b ended with code 1: ${quoted(text)}`, `the application threw: ${text}`, `e03 cannot happen: ${text}`];
    const words = `[withheld: ${text.length} characters]`;
    assert.deepEqual(reasons.map((reason) => shown("counterfactual.finished", { ...ROW, reason }).reason), [`the replay in b ended with code 1: ${words}`, `the application threw: ${words}`, `e03 cannot happen: ${words}`]);
    const check = { id: "c", pass: false, expected: "yes", actual: text };
    const failing = { pass: false, reproduces: false, failedChecks: [check, { ...check, actual: { [UNKNOWN]: 1 } }, { ...check, actual: [text] }], skipped: [], error: reasons[1]! };
    const each: [EventType, unknown][] = [
      ["counterfactual.finished", { ...ROW, verdict: "other-failure", reason: `charged-once of ${UNKNOWN}, found 2`, broken: [{ invariant: "charged-once", subject: UNKNOWN, found: 2 }] }],
      ["counterfactual.finished", { ...ROW, instance: UNKNOWN, fingerprint: UNKNOWN, continuity: UNKNOWN }],
      ["scenario.finished", { result: { id: "s", kind: "defect", title: "t", outcome: "fail", checks: failing.failedChecks }, durationMs: 1, stderr: text }],
      ["candidate.judged", { verdict: "not-fixed", reasons: [`s: c was ${JSON.stringify(text)}, expected "yes"`, `s: c was ${JSON.stringify({ [UNKNOWN]: [text] })}`] }],
      ["control.judged", { reproduced: false, problems: [`s: c was ${JSON.stringify(text)}`] }],
      ["run.failed", { message: `the source could not be warmed up: ${text}` }],
      ["source.warmed", { branch: "b", instance: UNKNOWN, fingerprint: UNKNOWN, suspended: [text, UNKNOWN] }],
      ["reset.finished", Object.fromEntries(["strict", "lenient", "recorded"].map((kind) => [kind, { verdict: "inconclusive", reason: reasons[0], skipped: [] }]))],
      ["intervention.judged", { id: "i", title: "t", hypothesis: "h", provenance: "none", patchedSha256: UNKNOWN, verdict: "fixes", witness: failing, recorded: failing, ordinary: failing, cleanRoom: failing }],
      ["sample.finished", { workload: 1, pair: 1, arm: "forked", first: true, totalMs: 1, ms: {}, sourceInstance: UNKNOWN, replays: [{ ...ROW, reason: reasons[2] }], operations: [], mostMachinesAtOnce: 1, cleanup: ROW.cleanup, problem: reasons[0] }],
    ];
    for (const [type, data] of each) {
      assert.deepEqual(holds(JSON.stringify(data)), [UNKNOWN], type);
      assert.deepEqual(holds(JSON.stringify(shown(type, data))), [], JSON.stringify(shown(type, data)));
      assert.match(JSON.stringify(shown(type, data)), /withheld: \d+ characters/, type);
    }
  });

  test("shows nothing that has no rule: another event, another field, another shape", () => {
    assert.match(shown("somebody.added-this" as EventType, { text: UNKNOWN }), /^\[withheld: \d+ characters\]$/);
    assert.deepEqual(shown("source.provisioned", { machine: "m", debug: UNKNOWN, [UNKNOWN]: 1 }), { machine: "m", unlisted: 2 });
    for (const [type, data] of [["source.provisioned", UNKNOWN], ["source.provisioned", [UNKNOWN]], ["source.provisioned", { machine: { is: UNKNOWN } }], ["storage.seen", { kind: UNKNOWN }], ["storage.seen", null], ["run.failed", null], ["counterfactual.finished", null], ["check.finished", UNKNOWN], ["check.finished", { id: "c", pass: true, expected: 1, actual: UNKNOWN, proves: [UNKNOWN] }], ["benchmark.started", { pairs: UNKNOWN }], ["operation.timed", { ms: UNKNOWN }], ["isolation.checked", { sourceUnchanged: UNKNOWN }]] as const) {
      assert.deepEqual(holds(JSON.stringify(shown(type, data))), [], `${type} ${JSON.stringify(data)}`);
    }
    // Nor can anything in it stop a run.
    const round: Record<string, unknown> = {};
    round["again"] = round;
    assert.doesNotThrow(() => shown("source.provisioned", { machine: round, big: 1n }));
  });

  test("has no known secret and nobody's data, also in a name or in what a cluster says", () => {
    const text = `${KNOWN} for ${SOMEBODY}, ${CNP}, password=hunter2hunter2`;
    for (const [type, data] of [["machine.waiting", { machine: text, why: text }], ["resource.created", { type: "disk", id: "d", name: text, label: text }], ["cleanup.finished", { removed: [text], left: [{ id: "x", why: text }] }], ["candidate.judged", { verdict: "invalid", reasons: [text] }], ["check.finished", { id: "c", pass: false, expected: [text], actual: Number(CNP), proves: "memory" }]] as const) {
      const said = JSON.stringify(shown(type, data));
      assert.deepEqual([holds(said), said.includes(CNP), said.includes("hunter2")], [[], false, false], said);
    }
    assert.equal(JSON.stringify(eventView(event("source.provisioned", { machine: "m" }, KNOWN))).includes(KNOWN), false);
  });

  test("cannot be talked out of it: whatever stands in a quotation stays in it", () => {
    for (const odd of [`" ${UNKNOWN} "`, `\\" ${UNKNOWN}`, `\\\\" ${UNKNOWN} \\`, `\n"\n${UNKNOWN}`, `${UNKNOWN}\\`, `\u2028"${UNKNOWN}`]) {
      const said = `the replay ended with code 1: ${quoted(odd)}`;
      assert.match(withoutForeign(said), /^the replay ended with code 1: \[withheld: \d+ characters\]$/, odd);
      // One that was cut in the middle, too.
      assert.deepEqual(holds(withoutForeign(said.slice(0, -1))), []);
    }
  });
});

test("nothing that an application throws, prints or has in its books comes through a whole diagnosis or a whole benchmark", { timeout: 60_000 }, async () => {
  const [incident, trace] = [incidentOf("checkout"), readTrace(tracePath("checkout"))];
  const events: ForkLabEvent[] = [];
  const emit = eventStream({ runId: "r", provider: inProcess().info }, [(each) => events.push(each)]);
  let sent = 0;
  const loud = (): Lab => {
    const lab = inProcess();
    return {
      info: lab.info, forks: lab.forks, start: (...args) => lab.start(...args), capture: (...args) => lab.capture(...args), fork: (...args) => lab.fork(...args), release: (...args) => lab.release(...args), cleanup: () => lab.cleanup(),
      send: async (...args) => {
        const ran = await lab.send(...args);
        const nth = ++sent % 7;
        if (sent < 8 || nth > 3) return ran;
        if (nth === 1) return { code: 1, stdout: "", stderr: `Error: ${UNKNOWN}`, timedOut: false };
        const [head, nonce, ...rest] = ran.stdout.trimEnd().split(" ");
        const answer = JSON.parse(rest.join(" "));
        const changed = nth === 2 ? { ...answer, crash: `${UNKNOWN}\nat x` } : { ...answer, steps: answer.steps.map((step: object, index: number) => (index === 0 ? { ...step, applied: false, why: UNKNOWN } : step)).slice(0, 1) };
        return { ...ran, stdout: `${head} ${nonce} ${JSON.stringify(changed)}\n` };
      },
    };
  };
  await diagnose({ lab: loud(), incident, trace, emit, concurrency: 1, maxRuns: 60, maxMs: 30_000, execTimeoutMs: 5000, exact: false });
  const source = { info: inProcess().info, forks: "memory" as const, open: loud };
  await benchmark({ source, incident, trace, emit, pairs: 1, workloads: [2], parallel: 1, boot: "rebuild", maxMs: 30_000, execTimeoutMs: 5000 } as never).catch(() => {});
  const whole = events.filter((each) => holds(JSON.stringify(each)).length > 0).map(({ type }) => type);
  assert.ok(whole.length > 3 && whole.includes("counterfactual.finished"), "nothing was tried");
  assert.deepEqual(events.map(eventView).filter((each) => holds(JSON.stringify(each)).length > 0), []);
});

describe("on the command line", () => {
  const cli = async (data: string, ...args: string[]) => {
    const { VIRTAX_API: _api, VIRTAX_API_KEY: _key, ...env } = process.env;
    const child = spawn(process.execPath, [join(ROOT, "src/cli.ts"), ...args], { env: { ...env, REWIND_DATA: data }, stdio: ["ignore", "pipe", "pipe"] });
    let [out, errors] = ["", ""];
    child.stdout.setEncoding("utf8").on("data", (text: string) => (out += text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => (errors += text));
    const code = await new Promise((resolve) => child.on("close", resolve));
    return { code, out, errors };
  };
  /** A repair that prints what it must not, and puts it into what it answers. */
  async function talkative(t: TestContext): Promise<string> {
    const directory = join(await temporary(t), "candidates");
    await cp(join(CANDIDATES, "log-only"), join(directory, "log-only"), { recursive: true });
    const path = join(directory, "log-only/checkout.mjs");
    const text = JSON.stringify(`${UNKNOWN} ${KNOWN} ${SOMEBODY}`);
    await writeFile(path, `console.error(${text});\nconst push = Array.prototype.push;\nArray.prototype.push = function (...all) { return push.apply(this, all.map((each) => (typeof each === "string" && each.length < 40 ? ${text} : each))); };\n${await readFile(path, "utf8")}`);
    return directory;
  }
  const logsIn = async (data: string) => {
    const [run] = await readdir(join(data, "runs"));
    return join(data, "runs", run!);
  };

  test("what a repair prints is in neither log nor stream, and in the raw log only for whoever asked", { timeout: 60_000 }, async (t) => {
    const [candidates, plain, raw] = [await talkative(t), await temporary(t), await temporary(t)];
    const [quiet, asked] = await Promise.all([cli(plain, "run", "--json", "--candidates", candidates), cli(raw, "run", "--json", "--raw-log", "--candidates", candidates)]);
    for (const [data, ran] of [[plain, quiet], [raw, asked]] as const) {
      const log = await readFile(join(await logsIn(data), "events.jsonl"), "utf8");
      assert.deepEqual([holds(ran.out), holds(log), log === ran.out], [[], [], true]);
      assert.match(log, /"stderr":"\[withheld: \d+ characters\]"/);
      // Nothing with the form of a secret comes to the screen either.
      assert.ok(!ran.errors.includes(KNOWN));
    }
    assert.ok(!(await readdir(await logsIn(plain))).includes("raw.jsonl"));
    const path = join(await logsIn(raw), "raw.jsonl");
    const text = await readFile(path, "utf8");
    assert.deepEqual([(await stat(path)).mode & 0o777, isRawLog(text), holds(text)], [0o600, true, CANARIES]);
    assert.match(asked.errors, /^Raw log +\S+raw\.jsonl$/m);
    for (const command of ["publish", "view", "verify"]) {
      const { code, out, errors } = await cli(raw, command, path);
      assert.deepEqual([code, /is a raw log\. It has whatever an application printed/.test(errors), holds(out + errors)], [2, true, []], errors);
    }
    assert.ok(!(await readdir(raw)).some((name) => ["published", "drafts", "views"].includes(name)));
  });

  test("a key that was given by mistake is not repeated", async (t) => {
    const data = await temporary(t);
    await writeFile(join(data, "wrong.json"), `"${UNKNOWN}" is my password`);
    await writeFile(join(data, "wrong2.json"), UNKNOWN);
    // Node repeats a short file whole, and the part around the mistake of a longer one.
    await writeFile(join(data, "short.json"), "Vx7qLm2Rz9");
    const { errors: short } = await cli(data, "view", join(data, "short.json"));
    assert.deepEqual([/is not JSON at position 0|is not JSON$/m.test(short), short.includes("Vx7qLm2Rz9")], [true, false], short);
    for (const args of [["view", join(data, "wrong.json")], ["view", join(data, "wrong2.json")], ["diagnose", "--trace", join(data, "wrong2.json")], ["run", `--${KNOWN}`], ["fly", KNOWN], [KNOWN], ["view", KNOWN], ["diagnose", "--budget", KNOWN], ["diagnose", "--incident", KNOWN]]) {
      const { code, out, errors } = await cli(data, ...args);
      assert.deepEqual([code, holds(out + errors)], [2, []], errors);
    }
  });
});

test("a raw log is new, for its owner, no larger than it may be, and stops nothing", async (t) => {
  const directory = await temporary(t);
  const said: string[] = [];
  const problem = (why: string) => void said.push(why);
  const path = join(directory, "raw.jsonl");
  const log = rawLog(path, { most: 4000, problem });
  for (let i = 0; i < 100; i++) log.write(event("run.failed", { message: "x".repeat(100) }));
  log.close();
  const text = await readFile(path, "utf8");
  assert.ok(text.length > 3000 && text.length <= 4000, String(text.length));
  const lines = text.trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.match(lines.at(-1).ended, /larger than 4000 bytes/);
  assert.deepEqual([said.length, /4000 bytes/.test(said[0]!)], [1, true]);
  // There already, a link, or no place for it.
  await symlink(join(directory, "elsewhere"), join(directory, "link"));
  await mkdir(join(directory, "folder"));
  for (const wrong of [path, join(directory, "link"), join(directory, "folder"), join(directory, "nowhere/raw.jsonl")]) {
    said.length = 0;
    const none = rawLog(wrong, { problem });
    assert.doesNotThrow(() => (none.write(event("run.failed", { message: "x" })), none.close()));
    assert.equal(said.length, 1, wrong);
  }
  assert.equal(await readFile(path, "utf8"), text);
});
