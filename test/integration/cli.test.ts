import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ForkLabEvent } from "../../src/experiment/events.ts";
import type { Report } from "../../src/experiment/report.ts";
import { CANDIDATES, ROOT, temporary } from "../support/index.ts";

/** Runs the CLI as a user would, and removes the run directory it reports. */
async function forklab(t: TestContext, ...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string; report?: string }> {
  const child = spawn(process.execPath, [join(ROOT, "src/cli.ts"), ...args], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
  const found = /^Report\s+(\S+report\.json)$/m.exec(stdout + stderr)?.[1];
  if (found === undefined) return { code, stdout, stderr };
  const report = join(ROOT, found);
  t.after(() => rm(dirname(report), { recursive: true, force: true }));
  return { code, stdout, stderr, report };
}

test("run writes a sealed report and an event log, and verify reproduces it", async (t) => {
  const ran = await forklab(t, "run", "--json", "--parallel", "3");
  assert.equal(ran.code, 0, ran.stderr);
  assert.match(ran.stderr, /^Provider\s+MOCK/m);
  const events = ran.stdout.trim().split("\n").map((line) => JSON.parse(line) as ForkLabEvent);
  assert.equal(events.at(-1)!.type, "run.finished");
  assert.equal(await readFile(join(dirname(ran.report!), "events.jsonl"), "utf8"), ran.stdout);

  const verified = await forklab(t, "verify", dirname(ran.report!), "--parallel", "1");
  assert.equal(verified.code, 0, verified.stderr);
  assert.match(verified.stdout, /Reproduced/);

  const report = JSON.parse(await readFile(ran.report!, "utf8")) as Report;
  const forged = join(await temporary(t), "report.json");
  await writeFile(forged, JSON.stringify({ ...report, body: { ...report.body, provider: { ...report.body.provider, live: true } } }));
  const refused = await forklab(t, "verify", forged);
  assert.equal(refused.code, 5);
  assert.match(refused.stderr, /no longer matches its digest/);
});

test("verify notices when the candidates are no longer the reported ones", async (t) => {
  const ran = await forklab(t, "run");
  const fewer = join(await temporary(t), "candidates");
  await cp(join(CANDIDATES, "log-only"), join(fewer, "log-only"), { recursive: true });
  const verified = await forklab(t, "verify", ran.report!, "--candidates", fewer);
  assert.equal(verified.code, 5);
  assert.match(verified.stderr, /differ in candidates/);
});

test("the exit code tells apart a run that accepts nothing", async (t) => {
  const only = join(await temporary(t), "candidates");
  await cp(join(CANDIDATES, "log-only"), join(only, "log-only"), { recursive: true });
  assert.equal((await forklab(t, "run", "--candidates", only)).code, 1);
  // Its time is up before the first candidate, and then nothing is accepted.
  const late = await forklab(t, "run", "--time", "100");
  assert.deepEqual([late.code, /the run was stopped before it finished/.test(late.stdout + late.stderr)], [3, true]);
});

test("Ctrl-C stops a hanging run at once, removes its branches, and blames no candidate", async (t) => {
  const directory = join(await temporary(t), "candidates");
  await cp(join(CANDIDATES, "log-only"), join(directory, "log-only"), { recursive: true });
  await writeFile(join(directory, "log-only/checkout.mjs"), "export function checkout() { while (true); }");
  // A process group of its own, so that the signal reaches the CLI and its commands together, as a terminal sends it.
  const child = spawn(process.execPath, [join(ROOT, "src/cli.ts"), "run", "--json", "--timeout", "60000", "--candidates", directory], {
    cwd: ROOT, detached: true, stdio: ["ignore", "pipe", "ignore"],
  });
  let stdout = "";
  let sent = false;
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (!sent && stdout.includes('"candidate.patched"')) {
      sent = true;
      setTimeout(() => process.kill(-child.pid!, "SIGINT"), 300);
    }
  });
  const code = await new Promise((resolve, reject) => child.on("error", reject).on("close", resolve));
  const events = stdout.trim().split("\n").map((line) => JSON.parse(line) as ForkLabEvent);

  assert.equal(code, 3);
  const judged = events.find((event) => event.type === "candidate.judged")!;
  assert.deepEqual(judged.data, { verdict: "error", reasons: ["the run was stopped while a command was running"] });
  const cleaned = events.find((event) => event.type === "cleanup.finished")!;
  assert.ok(cleaned.data.removed.includes("mock-machine-candidate-log-only"));
  assert.deepEqual(cleaned.data.left, []);
});

test("the live provider is refused, and wrong usage explains itself", async (t) => {
  const live = await forklab(t, "run", "--provider", "virtax");
  assert.equal(live.code, 2);
  assert.match(live.stderr, /has not been tried on a cluster/);
  assert.equal(live.report, undefined);
  for (const args of [["run", "--parallel", "0"], ["run", "--parallel", "2x"], ["run", "--nonsense"], ["fly"], ["verify"]]) {
    assert.equal((await forklab(t, ...args)).code, 2, args.join(" "));
  }
  assert.equal((await forklab(t, "--help")).code, 0);
});
