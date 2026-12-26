// What the command line does with incidents that need more than Node, where there is neither Docker nor a cluster. All of it
// is refused before anything is made. And `reproduce` and `publish`, on MOCK.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { settingsFrom } from "../../src/live/settings.ts";
import { sealSmoke } from "../../src/live/smoke.ts";
import { ROOT, temporary } from "../support/index.ts";
import { simulatedCluster, smokeOn } from "../support/simulated-cluster.ts";

function rewindlens(args: string[], env: Record<string, string> = {}) {
  const { VIRTAX_API: _api, VIRTAX_API_KEY: _key, ...rest } = process.env;
  const child = spawn(process.execPath, [join(ROOT, "src/cli.ts"), ...args], { cwd: ROOT, env: { ...rest, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  return new Promise<{ code: number | null; output: string }>((resolve, reject) => child.on("error", reject).on("close", (code) => resolve({ code, output })));
}

async function changedTrace(t: TestContext, change: (trace: any) => void): Promise<string> {
  const trace = JSON.parse(await readFile(join(ROOT, "fixtures/incidents/orders/trace.json"), "utf8"));
  change(trace);
  const path = join(await temporary(t), "trace.json");
  await writeFile(path, JSON.stringify(trace));
  return path;
}

describe("refused, with nothing made", { concurrency: 4 }, () => {
  for (const [args, why] of [
    [["diagnose", "--incident", "orders"], /orders runs on PostgreSQL 17, and mock has only Node\. Give --provider container/],
    [["reproduce", "--incident", "orders"], /mock has only Node/],
    [["benchmark", "--incident", "orders"], /mock has only Node/],
    [["benchmark", "--incident", "orders", "--provider", "container"], /container goes with diagnose and reproduce/],
    [["run", "--provider", "container"], /container goes with diagnose and reproduce/],
    [["diagnose", "--incident", "orders", "--provider", "virtax"], /needs PostgreSQL 17 in its machines besides Node\. Give --image/],
    [["diagnose", "--incident", "orders", "--provider", "virtax", "--image", "registry.example/guest"], /--proof <smoke\.json>/],
    [["diagnose", "--provider", "container", "--proof", "x"], /--proof goes with --provider virtax/],
    [["reproduce", "--exact"], /belong to diagnose/],
    [["reproduce", "--live"], /--live belongs to smoke/],
    [["publish"], /publish takes one diagnosis/],
    [["publish", "package.json"], /package\.json is no diagnosis/],
  ] satisfies [string[], RegExp][]) {
    test(args.join(" "), async () => {
      const { code, output } = await rewindlens(args);
      assert.equal(code, 2, output);
      assert.match(output, why);
    });
  }

  test("a trace with an event this application does not know, or without an argument it needs", async (t) => {
    for (const [change, why] of [
      [(trace: any) => (trace.events[0].action = "order.cancelled"), /p01: orders has no action order\.cancelled/],
      [(trace: any) => delete trace.events[4].args.units, /p05: stock\.delivered needs the argument units/],
    ] satisfies [(trace: any) => void, RegExp][]) {
      const { code, output } = await rewindlens(["diagnose", "--provider", "container", "--trace", await changedTrace(t, change)]);
      assert.equal(code, 2, output);
      assert.match(output, why);
    }
  });

  test("a proof that was made with another image vouches for nothing here", async (t) => {
    // Evidence that would be accepted for the image it was made with, made up from a SIMULATED run.
    const env = { VIRTAX_API: "127.0.0.2", VIRTAX_API_KEY: "not-a-key" };
    const { body } = await smokeOn(await simulatedCluster(t));
    const proof = join(await temporary(t), "smoke.json");
    await writeFile(proof, JSON.stringify(sealSmoke({ ...body, cluster: { build: "made-up", live: true }, client: { ...body.client, apiSha256: settingsFrom(env).apiSha256 } })));
    const { code, output } = await rewindlens(["diagnose", "--incident", "orders", "--provider", "virtax", "--image", "registry.example/guest", "--proof", proof], env);
    assert.equal(code, 2, output);
    assert.match(output, /it was made with the image docker\.io\/library\/node:22-alpine/);
    assert.doesNotMatch(output, /not-a-key/);
  });
});

test("reproduce: four replays, both answers twice, and no word of a witness", async () => {
  const { code, output } = await rewindlens(["reproduce"]);
  assert.equal(code, 0, output);
  assert.match(output, /Alone +clean, clean\nFull trace +reproduces, reproduces\n/);
  assert.match(output, /REPRODUCED, not live\. Which events it takes was not asked/);
  assert.doesNotMatch(output, /Witness/);

  // Only cut short, and so not what `verify` calls the same as a whole diagnosis.
  const path = join(ROOT, /Report +(\S+diagnosis\.json)/.exec(output)![1]!);
  const { body, evidence } = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual([evidence.counterfactuals.length, body.claim, body.interventions], [4, "reproduces", []]);

  const published = await rewindlens(["publish", path]);
  assert.equal(published.code, 0, published.output);
  const copy = join(ROOT, /Public copy +(\S+\.json)/.exec(published.output)![1]!);
  assert.ok(existsSync(copy));
  const text = await readFile(copy, "utf8");
  assert.equal(JSON.parse(text).provider.live, false);
  assert.ok(!text.includes(evidence.sourceInstance));
});

test("reproduce on a trace that does not fail says so with its exit code", async (t) => {
  const trace = JSON.parse(await readFile(join(ROOT, "fixtures/incidents/checkout/trace.json"), "utf8"));
  const path = join(await temporary(t), "trace.json");
  await writeFile(path, JSON.stringify({ ...trace, events: trace.events.slice(0, 2) }));
  const { code, output } = await rewindlens(["reproduce", "--trace", path]);
  assert.equal(code, 1, output);
  assert.match(output, /NOT REPRODUCED/);
});
