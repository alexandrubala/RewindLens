// What happens when what happens cannot be written down any more, as on a full disk: nothing new is begun, what runs is let
// finish, everything is removed, and the result is no evidence. On MOCK and with the command itself. See also lost-events-virtax.test.ts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { benchmark } from "../../src/benchmark/benchmark.ts";
import { diagnose } from "../../src/causal/diagnosis.ts";
import { runExperiment } from "../../src/experiment/run.ts";
import { loadCandidates } from "../../src/experiment/candidate.ts";
import { checkoutSubject } from "../../src/subjects/checkout.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";
import { FULL, fullAt } from "../support/full-disk.ts";
import { altered, CANDIDATES, mock, ROOT, temporary } from "../support/index.ts";

const TRACE = readTrace(tracePath("payouts"));

describe("an event that is lost", { concurrency: 4 }, () => {
  for (const [type, nth] of [["run.started", 1], ["source.provisioned", 1], ["point.captured", 1], ["branch.forked", 1], ["scenario.finished", 6], ["candidate.judged", 1], ["baseline.rechecked", 1], ["cleanup.finished", 1], ["run.finished", 1]] as const) {
    test(`ends an experiment: ${type} ${nth}`, async (t) => {
      const provider = await mock(t);
      const log = fullAt(type, nth);
      const late: string[] = [];
      let atOnce = 0;
      let cleaned = 0;
      const { body } = await runExperiment({
        provider: altered(provider, {
          provision: async (name, files) => (log.full() && late.push(name), await provider.provision(name, files)),
          capture: async (machine, name) => (log.full() && late.push(name), await provider.capture(machine, name)),
          fork: async (point, name) => (log.full() && late.push(name), await provider.fork(point, name)),
          exec: async (...args) => {
            atOnce++;
            try {
              return await provider.exec(...args);
            } finally {
              atOnce--;
            }
          },
          cleanup: async () => {
            assert.equal(atOnce, 0, "it was cleaned up while a branch was still at work");
            cleaned++;
            return await provider.cleanup();
          },
        }),
        subject: await checkoutSubject(), candidates: await loadCandidates(CANDIDATES), maxParallel: 2, execTimeoutMs: 20_000, emit: log.emit,
      });
      assert.deepEqual(late, []);
      assert.deepEqual([body.outcome, body.accepted, body.cleanedUp, cleaned], ["inconclusive", [], true, 1]);
      assert.match(body.problems.join("\n"), FULL);
    });
  }

  for (const [type, nth] of [["diagnosis.started", 1], ["source.warmed", 1], ["point.captured", 1], ["counterfactual.finished", 3], ["reset.finished", 1], ["intervention.judged", 1], ["isolation.checked", 1], ["cleanup.finished", 1], ["diagnosis.finished", 1]] as const) {
    test(`ends a diagnosis: ${type} ${nth}`, async () => {
      const lab = new MockLab();
      const log = fullAt(type, nth);
      const late: string[] = [];
      const live = new Set<string>();
      const [start, fork, release, cleanup] = [lab.start.bind(lab), lab.fork.bind(lab), lab.release.bind(lab), lab.cleanup.bind(lab)];
      const { body, evidence } = await diagnose({
        lab: Object.assign(lab, {
          start: async (...args: Parameters<typeof start>) => (log.full() && late.push(args[0]), live.add(args[0]), await start(...args)),
          fork: async (...args: Parameters<typeof fork>) => (log.full() && late.push(args[1]), live.add(args[1]), await fork(...args)),
          release: async (name: string) => (live.delete(name), await release(name)),
          cleanup: async () => {
            assert.deepEqual([...live].filter((name) => !["source", "bystander"].includes(name)), [], "it was cleaned up while a branch was still there");
            return await cleanup();
          },
        }),
        incident: incidentOf("payouts"), trace: TRACE, emit: log.emit, concurrency: 2, maxRuns: 400, maxMs: 60_000, execTimeoutMs: 20_000, exact: false,
      });
      // Of two that run at once the other one may be on its way already. It is waited for, and nothing follows it.
      assert.ok(late.length <= 1, late.join());
      assert.deepEqual([body.outcome, body.cleanedUp, evidence.cleanup.left], ["inconclusive", true, []]);
      assert.match(body.problems.join("\n"), FULL);
    });
  }

  test("ends a benchmark of a mock too, with what it had measured", async () => {
    const log = fullAt("sample.finished", 2);
    const { body, evidence } = await benchmark({ incident: incidentOf("payouts"), trace: TRACE, workloads: [50], pairs: 2, parallel: 2, maxMs: 600_000, execTimeoutMs: 20_000, emit: log.emit, source: { info: new MockLab().info, forks: "rebuilt", open: () => new MockLab() } });
    assert.deepEqual([body.outcome, body.equivalent, evidence.samples.length], ["inconclusive", false, 2]);
    assert.match(body.problems.join("\n"), FULL);
  });
});

/** The command with a limit on how large a file may get, set by the kernel. It is what a full disk looks like, half a line included. */
async function limited(blocks: number, data: string, ...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const { VIRTAX_API: _api, VIRTAX_API_KEY: _key, ...env } = process.env;
  const child = spawn("sh", ["-c", `ulimit -f ${blocks} && exec "$0" "$@"`, process.execPath, join(ROOT, "src/cli.ts"), ...args], { cwd: ROOT, env: { ...env, REWIND_DATA: data } });
  let [stdout, stderr] = ["", ""];
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
  return { code, stdout, stderr };
}

describe("the command with a disk that fills up", { concurrency: 3 }, () => {
  for (const [command, kind, args] of [["diagnose", "diagnoses", ["--incident", "payouts"]], ["benchmark", "benchmarks", ["--workload", "50", "--pairs", "1"]], ["run", "runs", []]] as const) {
    test(`${command} says that it proves nothing, and leaves no process and no sandbox`, async (t) => {
      const data = await temporary(t);
      const { code, stdout, stderr } = await limited(command === "run" ? 6 : 8, data, command, ...args);
      assert.equal(code, 3, stdout + stderr);
      assert.match(stdout + stderr, /not everything that happened could be written down/);
      assert.match(stdout + stderr, /EFBIG/);
      const [run] = await readdir(join(data, kind));
      const log = await readFile(join(data, kind, run!, "events.jsonl"), "utf8");
      // What is there of the log can still be read, but for the line that did not fit.
      const lines = log.split("\n").filter((line) => line !== "");
      assert.ok(lines.length > 2);
      assert.ok(lines.slice(0, -1).every((line) => typeof (JSON.parse(line) as { seq: number }).seq === "number"));
      for (const name of await readdir(join(data, kind, run!))) {
        if (name.endsWith(".json")) assert.equal((JSON.parse(await readFile(join(data, kind, run!, name), "utf8") || "{}") as { body?: { outcome: string } }).body?.outcome ?? "inconclusive", "inconclusive");
      }
      assert.deepEqual(await readdir(join(data, "sandboxes")).catch(() => []), []);
    });
  }
});
