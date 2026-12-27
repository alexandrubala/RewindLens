// What the command line does with incidents that need more than Node, where there is neither Docker nor a cluster. All of it
// is refused before anything is made. And `reproduce` and `publish`, on MOCK.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { GUEST_IMAGE } from "../../src/live/images.ts";
import { sealDiagnosis } from "../../src/causal/report.ts";
import { settingsFrom } from "../../src/live/settings.ts";
import { sealSmoke } from "../../src/live/smoke.ts";
import { ContainerLab } from "../../src/providers/container/container-lab.ts";
import { DATA, ROOT, temporary } from "../support/index.ts";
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
    [["reproduce", "--exact"], /--exact belongs to diagnose/],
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
    const env = { VIRTAX_API: "127.0.0.2", VIRTAX_API_KEY: "not-a-key", VIRTAX_PLAINTEXT: "loopback" };
    const { body } = await smokeOn(await simulatedCluster(t));
    const proof = join(await temporary(t), "smoke.json");
    await writeFile(proof, JSON.stringify(sealSmoke({ ...body, cluster: { build: "made-up", live: true }, client: { ...body.client, apiSha256: settingsFrom(env).apiSha256 } })));
    const { code, output } = await rewindlens(["diagnose", "--incident", "orders", "--provider", "virtax", "--image", GUEST_IMAGE, "--proof", proof], env);
    assert.equal(code, 2, output);
    assert.match(output, /it was made with the image public\.ecr\.aws\/docker\/library\/node@sha256:83d923b3/);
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

test("publish keeps a report with somebody's own words back until they have read the very text", async (t) => {
  const trace = JSON.parse(await readFile(join(ROOT, "fixtures/incidents/checkout/trace.json"), "utf8"));
  const path = join(await temporary(t), "trace.json");
  await writeFile(path, JSON.stringify({ ...trace, title: "What happened to Jane Example of 12 Harbour Street" }));
  const made = await rewindlens(["reproduce", "--trace", path]);
  assert.equal(made.code, 0, made.output);
  const report = join(ROOT, /Report +(\S+diagnosis\.json)/.exec(made.output)![1]!);
  const { run } = JSON.parse(await readFile(report, "utf8"));
  const [draft, published] = ["drafts", "published"].map((directory) => join(DATA, directory, `${run.id}.json`)) as [string, string];

  const refused = await rewindlens(["publish", report]);
  assert.equal(refused.code, 2, refused.output);
  assert.match(refused.output, /nothing was published[^]*the trace is not a part of this repository's/);
  assert.deepEqual([existsSync(draft), existsSync(published)], [true, false]);
  const digest = /--reviewed ([0-9a-f]{64})/.exec(refused.output)![1]!;
  assert.equal(createHash("sha256").update(await readFile(draft)).digest("hex"), digest);

  const other = await rewindlens(["publish", report, "--reviewed", "0".repeat(64)]);
  assert.deepEqual([other.code, existsSync(published)], [2, false], other.output);
  const read = await rewindlens(["publish", report, "--reviewed", digest]);
  assert.equal(read.code, 0, read.output);
  assert.equal(await readFile(published, "utf8"), await readFile(draft, "utf8"));
});

test("a report that somebody else wrote is refused before anything is run because of it", async (t) => {
  const directory = await temporary(t);
  const made = await rewindlens(["reproduce"]);
  const { run, body, evidence } = JSON.parse(await readFile(join(ROOT, /Report +(\S+diagnosis\.json)/.exec(made.output)![1]!), "utf8"));
  // Each one sealed as if it had come out like that, since anybody can work a digest out.
  const files: [string, string | object, string[], RegExp][] = [
    ["null", "null", ["verify"], /is not a RewindLens report/],
    ["deep", "[".repeat(5000) + "]".repeat(5000), ["verify"], /nested more than 64 deep/],
    ["key", '{"__proto__":{}}', ["view"], /a key "__proto__"/],
    ["budget", sealDiagnosis(run, { ...body, settings: { ...body.settings, maxRuns: 1e9 } }, evidence), ["verify"], /budget of replays takes a whole number from 1 to 100000/],
    ["events", sealDiagnosis(run, { ...body, trace: { ...body.trace, events: Array.from({ length: 201 }, (_, index) => ({ id: `e${index}`, action: "x", deps: [], args: {} })) } }, evidence), ["verify"], /201 events, and 1 to 200 are possible/],
    ["image", sealDiagnosis({ ...run, image: { reference: "--volume=/:/host", digest: "x" } }, { ...body, provider: { ...body.provider, label: ContainerLab.label } }, evidence), ["verify"], /is no usable image reference/],
  ];
  for (const [name, content, command, why] of files) {
    const path = join(directory, `${name}.json`);
    await writeFile(path, typeof content === "string" ? content : JSON.stringify(content));
    const { code, output } = await rewindlens([...command, path]);
    assert.equal(code, 2, `${name}: ${output}`);
    assert.match(output, why, name);
    assert.doesNotMatch(output, /^Report/m, name);
  }
});

test("--reviewed belongs to publish", async () => {
  const { code, output } = await rewindlens(["reproduce", "--reviewed", "0".repeat(64)]);
  assert.equal(code, 2, output);
  assert.match(output, /--reviewed belongs to publish/);
});

test("a trace of one's own is not called synthetic, and a report from before there was such a word is still reproduced", async (t) => {
  const trace = JSON.parse(await readFile(join(ROOT, "fixtures/incidents/checkout/trace.json"), "utf8"));
  const directory = await temporary(t);
  const made = async (name: string, changes: object) => {
    const path = join(directory, name);
    await writeFile(path, JSON.stringify({ ...trace, title: "Another case", ...changes }));
    const { code, output } = await rewindlens(["reproduce", "--trace", path]);
    assert.equal(code, 0, output);
    return { output, report: join(ROOT, /Report +(\S+diagnosis\.json)/.exec(output)![1]!) };
  };
  const [real, declared] = await Promise.all([made("real.json", {}), made("declared.json", { synthetic: true })]);
  assert.match(real.output, /Another case \(not declared synthetic\)/);
  assert.match(declared.output, /Another case \(synthetic\)/);
  // As it was written then: every report said it, and no trace did.
  const { run, body, evidence } = JSON.parse(await readFile(declared.report, "utf8"));
  delete body.trace.synthetic;
  const before = join(directory, "before.json");
  await writeFile(before, JSON.stringify(sealDiagnosis(run, body, evidence)));
  const verified = await Promise.all([before, real.report, declared.report].map((path) => rewindlens(["verify", path])));
  assert.deepEqual(verified.map(({ code }) => code), [0, 0, 0], verified.map(({ output }) => output).join("\n"));
  assert.match(verified[0]!.output, /Reproduced/);
});
