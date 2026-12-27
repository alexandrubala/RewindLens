// The `diagnose` command, on MOCK, and its refusals where there is no cluster.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { cp, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { sealDiagnosis, type DiagnosisReport } from "../../src/causal/report.ts";
import { settingsFrom } from "../../src/live/settings.ts";
import { sealSmoke } from "../../src/live/smoke.ts";
import { DATA, ROOT, temporary } from "../support/index.ts";
import { simulatedCluster, smokeOn } from "../support/simulated-cluster.ts";

const KEY = "canary-key-that-must-not-show";
const RECORDED = JSON.parse(readFileSync(join(ROOT, "fixtures/incidents/checkout/trace.json"), "utf8"));

function start(env: Record<string, string>, args: string[], onOutput: (output: string, pid: number) => void = () => {}) {
  const { VIRTAX_API: _api, VIRTAX_API_KEY: _key, ...rest } = process.env;
  // In a process group of its own, so that a test can do to it what Ctrl-C in a terminal does.
  const child = spawn(process.execPath, [join(ROOT, "src/cli.ts"), ...args], { cwd: ROOT, env: { ...rest, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let output = "";
  const collect = (chunk: Buffer) => {
    output += chunk;
    onOutput(output, child.pid!);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  return new Promise<{ code: number | null; output: string; pid: number }>((resolve, reject) =>
    child.on("error", reject).on("close", (code) => resolve({ code, output, pid: child.pid! })),
  );
}
const forklab = (...args: string[]) => start({}, args);

async function traceFile(t: TestContext, changes: object): Promise<string> {
  const path = join(await temporary(t), "trace.json");
  await writeFile(path, JSON.stringify({ ...RECORDED, ...changes }));
  return path;
}
const events = (...ids: string[]) => ({ events: RECORDED.events.filter(({ id }: { id: string }) => ids.includes(id)) });

/** Whether any process of the group is still there. */
async function gone(group: number): Promise<boolean> {
  for (let tries = 0; tries < 50; tries++) {
    try {
      process.kill(-group, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

describe("diagnose", { concurrency: 3 }, () => {
  test("writes the diagnosis, every replay and every event, and verify reproduces it", async (t) => {
    const { code, output } = await forklab("diagnose", "--trace", await traceFile(t, events("e03", "e05", "e06", "e09")), "--parallel", "3");
    assert.equal(code, 0, output);
    assert.match(output, /MOCK/);
    assert.match(output, /Witness +3 events\. Every single event in it is needed, each shown 2 times\. Shorter ones were not ruled out/);
    assert.match(output, /DIAGNOSED, not live/);
    const path = join(ROOT, /Report +(\S+diagnosis\.json)/.exec(output)![1]!);
    const report = JSON.parse(await readFile(path, "utf8"));
    assert.equal(report.body.provider.live, false);
    const log = (await readFile(join(dirname(path), "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(log.map(({ seq }) => seq), log.map((_, index) => index + 1));
    assert.ok(log.every(({ live, provider }) => live === false && provider === "mock"));
    assert.equal(log.filter(({ type }) => type === "counterfactual.finished").length, report.evidence.counterfactuals.length);
    assert.match(await readFile(join(dirname(path), "counterfactuals.md"), "utf8"), /\| Run \| Purpose \| Events left out \| Result \|/);

    const again = await forklab("verify", dirname(path), "--parallel", "4");
    assert.equal(again.code, 0, again.output);
    assert.match(again.output, /Reproduced a new run gives the same digest/);

    const copy = join(await temporary(t), "copy");
    await cp(dirname(path), copy, { recursive: true });
    report.evidence.counterfactuals[0].verdict = "reproduces";
    await writeFile(join(copy, "diagnosis.json"), JSON.stringify(report));
    const changed = await forklab("verify", copy);
    assert.equal(changed.code, 5);
    assert.match(changed.output, /CHANGED/);
  });

  test("a search that its budget ended is reproduced at another --parallel, and an older one that stopped elsewhere is not comparable", async (t) => {
    const { code, output } = await forklab("diagnose", "--trace", await traceFile(t, events("e01", "e03", "e05", "e06", "e09")), "--budget", "11", "--parallel", "1");
    assert.equal(code, 3, output);
    const path = join(ROOT, /Report +(\S+diagnosis\.json)/.exec(output)![1]!);
    const report = JSON.parse(await readFile(path, "utf8")) as DiagnosisReport;
    const directory = await temporary(t);
    // As before the budget was charged in an order of its own, when a search with one replay at a time got further.
    const { charged, ...evidence } = report.evidence;
    assert.ok(charged! <= 11);
    const further = { ...report.body, search: { ...report.body.search!, oneMinimal: { ...report.body.search!.oneMinimal, missing: ["the search ended before every deletion of this witness was replayed, further on"] } } };
    const older = join(directory, "older.json");
    await writeFile(older, JSON.stringify(sealDiagnosis(report.run, further, evidence)));
    const changed = join(directory, "changed.json");
    await writeFile(changed, JSON.stringify(sealDiagnosis(report.run, further, report.evidence)));
    const [same, notComparable, different] = await Promise.all([forklab("verify", path, "--parallel", "4"), forklab("verify", older), forklab("verify", changed)]);
    assert.equal(same.code, 0, same.output);
    assert.match(same.output, /Reproduced a new run gives the same digest/);
    assert.equal(notComparable.code, 3, notComparable.output);
    assert.match(notComparable.output, /NOT COMPARABLE[^]*from before budgets ended a search at the same place/);
    assert.doesNotMatch(notComparable.output, /DIFFERENT|Reproduced/);
    assert.equal(different.code, 5, different.output);
    assert.match(different.output, /DIFFERENT[^]*they differ in search/);
  });

  test("it runs without the SDK installed", async (t) => {
    const hide = `
      import { registerHooks } from "node:module";
      registerHooks({ resolve(specifier, context, next) {
        if (/^virtax(\\/|$)/.test(specifier)) throw Object.assign(new Error("hidden by a test"), { code: "ERR_MODULE_NOT_FOUND" });
        return next(specifier, context);
      } });`;
    const env = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(hide)}` };
    const { code, output } = await start(env, ["diagnose", "--trace", await traceFile(t, events("e03"))]);
    assert.equal(code, 1, output);
    assert.match(output, /NOT-REPRODUCED/);
    // The hook is at work: what needs the SDK does not find it.
    const live = await start({ ...env, VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: KEY, VIRTAX_PLAINTEXT: "loopback" }, ["smoke", "--live"]);
    assert.deepEqual([live.code, /SDK is not installed/.test(live.output)], [2, true], live.output);
  });

  test("the exit code tells apart a trace without the failure and a search that ran out", async (t) => {
    const [clean, budget] = await Promise.all([
      forklab("diagnose", "--trace", await traceFile(t, events("e01", "e03"))),
      forklab("diagnose", "--trace", await traceFile(t, events("e01", "e03", "e06", "e09")), "--budget", "5"),
    ]);
    assert.equal(clean.code, 1, clean.output);
    assert.match(clean.output, /NOT-REPRODUCED/);
    assert.equal(budget.code, 3, budget.output);
    assert.match(budget.output, /was NOT shown[^]*INCONCLUSIVE/);
  });

  test("what cannot be done is refused, with a reason", async (t) => {
    const long = { events: Array.from({ length: 30 }, (_, index) => ({ id: `x${index}`, action: "health.checked" })) };
    for (const [args, reason] of [
      [["--provider", "virtax"], /has not been tried on a cluster[^]*--proof <smoke\.json>/],
      [["--provider", "elsewhere"], /no such provider/],
      [["--proof", "x.json"], /goes with --provider virtax/],
      [["--live"], /belongs to smoke/],
      [["--incident", "unheard-of"], /no such incident: unheard-of\. There is checkout and inventory/],
      [["--trace", "/nowhere.json"], /cannot read/],
      [["--trace", await traceFile(t, { events: [{ id: "a", action: "x", deps: ["b"] }] })], /a depends on "b"/],
      [["--trace", await traceFile(t, {}), "--incident", "inventory"], /is a trace of checkout, not of inventory/],
      [["--trace", await traceFile(t, long), "--exact"], /at most 24 events, and this one has 30/],
      [["--parallel", "5"], /--parallel takes a whole number from 1 to 4/],
      [["--budget", "0"], /--budget takes/],
      [["--seed", "-1"], /--seed|argument/],
    ] as const) {
      const { code, output } = await forklab("diagnose", ...args);
      assert.equal(code, 2, `${args.join(" ")}: ${output}`);
      assert.match(output, reason);
    }
  });

  test("the gate of the smoke test holds here too, up to a cluster that has to answer", async (t) => {
    // Evidence that would be accepted, made up from a SIMULATED run and kept in a temporary file.
    const { body } = await smokeOn(await simulatedCluster(t));
    const env = { VIRTAX_API: "127.0.0.2", VIRTAX_API_KEY: KEY, VIRTAX_PLAINTEXT: "loopback" };
    const { apiSha256 } = settingsFrom(env);
    const madeUp = { ...body, cluster: { build: "made-up", live: true }, client: { ...body.client, apiSha256 } };
    const directory = await temporary(t);
    const file = async (name: string, content: unknown) => {
      await writeFile(join(directory, name), JSON.stringify(content));
      return join(directory, name);
    };
    const simulated = await file("simulated.json", sealSmoke({ ...madeUp, cluster: body.cluster }));
    const other = await file("other.json", sealSmoke({ ...madeUp, client: body.client }));
    const accepted = await file("accepted.json", sealSmoke(madeUp));
    const virtax = (proof: string, given: Record<string, string> = env) => start(given, ["diagnose", "--provider", "virtax", "--proof", proof]);
    // The last one takes the SDK about 20 seconds, for nothing answers there.
    const [noEnv, notLive, elsewhere, unreachable] = await Promise.all([virtax(accepted, {}), virtax(simulated), virtax(other), virtax(accepted)]);
    assert.deepEqual([noEnv.code, notLive.code, elsewhere.code, unreachable.code], [2, 2, 2, 3]);
    assert.match(noEnv.output, /set VIRTAX_API and VIRTAX_API_KEY/);
    assert.match(notLive.output, /not made on a live cluster/);
    assert.match(elsewhere.output, /another VIRTAX_API/);
    assert.match(unreachable.output, /no live run: /);
    assert.ok([noEnv, notLive, elsewhere, unreachable].every(({ output }) => !output.includes(KEY)));
  });

  test("Ctrl-C, kill, a hang-up and even kill -9 leave no process behind", async () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGKILL"] as const) {
      let sent = false;
      const { code, output, pid } = await start({}, ["diagnose", "--json"], (seen, group) => {
        if (sent || !seen.includes('"counterfactual.finished"')) return;
        sent = true;
        // Ctrl-C reaches the whole group. A kill reaches only the command, which then cannot clean up.
        process.kill(signal === "SIGINT" ? -group : group, signal);
        // A terminal that closes sends one, and so does the shell in it.
        if (signal === "SIGHUP") setTimeout(() => process.kill(group, signal), 5);
      });
      assert.equal(code, signal === "SIGKILL" ? null : 3, output.slice(-2000));
      if (signal !== "SIGKILL") {
        assert.match(output, /the run was stopped/);
        assert.match(output, /"type":"cleanup\.finished"[^\n]*"left":\[\]/);
        assert.match(output, /Outcome +INCONCLUSIVE/);
      }
      assert.equal(await gone(pid), true, signal);
    }
  });

  test("a terminal that goes away with its output does not keep a run from cleaning up", async () => {
    const child = spawn(process.execPath, [join(ROOT, "src/cli.ts"), "diagnose", "--json"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const ended = new Promise((resolve) => child.on("exit", (code, signal) => resolve(code ?? signal)));
    let seen = "";
    await new Promise<void>((resolve) =>
      child.stdout.on("data", (chunk) => {
        seen += chunk;
        if (seen.includes('"counterfactual.finished"')) resolve();
      }),
    );
    // Nobody reads any more, so every write from here on fails.
    child.stdout.destroy();
    child.stderr.destroy();
    process.kill(child.pid!, "SIGHUP");
    assert.equal(await ended, 3);
    assert.equal(await gone(child.pid!), true);
    const { runId } = JSON.parse(seen.split("\n")[0]!) as { runId: string };
    const log = await readFile(join(DATA, "diagnoses", runId, "events.jsonl"), "utf8");
    assert.match(log, /"type":"cleanup\.finished"[^\n]*"left":\[\]/);
  });
});
