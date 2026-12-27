// The commands that need a cluster, where there is none: they have to refuse, say why, and never show the key. The only
// addresses used are this computer's own.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, test } from "node:test";
import { control } from "virtax/testing";
import { settingsFrom } from "../../src/live/settings.ts";
import { sealSmoke } from "../../src/live/smoke.ts";
import { DATA, ROOT, temporary } from "../support/index.ts";
import { simulatedCluster, smokeOn } from "../support/simulated-cluster.ts";

const KEY = "canary-key-that-must-not-show";

/** Makes the SDK impossible to find, as before `npm ci`. */
const WITHOUT_SDK = `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from "node:module";
  registerHooks({
    resolve(specifier, context, next) {
      if (!/^virtax(\\/|$)/.test(specifier)) return next(specifier, context);
      throw Object.assign(new Error("hidden by a test: " + specifier), { code: "ERR_MODULE_NOT_FOUND" });
    },
  });
`)}`;

const forklab = (env: Record<string, string>, ...args: string[]) => node(env, join(ROOT, "src/cli.ts"), ...args);

async function node(env: Record<string, string>, ...args: string[]): Promise<{ code: number | null; output: string }> {
  const { VIRTAX_API: _api, VIRTAX_API_KEY: _key, ...rest } = process.env;
  const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...rest, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const code = await new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
  return { code, output };
}

/** Where smoke tests on a cluster leave their evidence. Refused ones must leave none. */
const evidence = () => (existsSync(join(DATA, "live")) ? readdirSync(join(DATA, "live")).sort() : []);

/** An address has no port, and the SDK dials 7400. Somebody may need that one, so the command is led to the port that was free. */
const dialing = (port: number) => `data:text/javascript,${encodeURIComponent(`
  import { dialWith } from ${JSON.stringify(pathToFileURL(join(ROOT, "node_modules/virtax/dist/internal/wire.js")).href)};
  dialWith({ resolve: async (name) => [name], port: ${port} });
`)}`;

/** One that nobody listens at. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe("commands that need a cluster", { concurrency: true }, () => {
  test("nothing starts without --live, both variables, and a proof", async (t) => {
    const env = { VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: KEY };
    const missing = join(await temporary(t), "missing.json");
    for (const [given, args, reason] of [
      [env, ["smoke"], /Add --live/],
      [{}, ["smoke", "--live"], /set VIRTAX_API and VIRTAX_API_KEY/],
      [{ VIRTAX_API: "127.0.0.1" }, ["smoke", "--live"], /set VIRTAX_API_KEY/],
      [env, ["smoke", "--live", "--provider", "virtax"], /--provider belongs to/],
      [env, ["smoke", "--live", "--wait", "0"], /--wait takes a whole number/],
      [env, ["run", "--provider", "virtax"], /--proof <smoke\.json>/],
      [env, ["run", "--provider", "virtax", "--proof", missing], /cannot read/],
      [{}, ["run", "--provider", "virtax", "--proof", missing], /set VIRTAX_API and VIRTAX_API_KEY/],
      [env, ["run", "--proof", missing], /goes with --provider virtax/],
      [env, ["run", "--live"], /belongs to smoke/],
    ] as const) {
      const { code, output } = await forklab(given, ...args);
      assert.equal(code, 2, `${args.join(" ")}: ${output}`);
      assert.match(output, reason);
      assert.ok(!output.includes(KEY));
    }
  });

  test("without the SDK installed, the demo runs, and what needs a cluster says what to do", async () => {
    const cli = ["--import", WITHOUT_SDK, join(ROOT, "src/cli.ts")];
    const [demo, smoke] = await Promise.all([
      node({}, ...cli, "run"),
      node({ VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: KEY }, ...cli, "smoke", "--live"),
    ]);
    assert.equal(demo.code, 0, demo.output);
    assert.match(demo.output, /accepted: root-cause/);
    assert.equal(smoke.code, 2, smoke.output);
    assert.match(smoke.output, /SDK is not installed\. Run: npm ci/);
  });

  test("the key is taken out of an error that repeats it", async () => {
    const { code, output } = await forklab({ VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: KEY }, "run", "--provider", "virtax", "--proof", `/nowhere/${KEY}.json`);
    assert.equal(code, 2);
    assert.match(output, /cannot read \/nowhere\/\[redacted\]\.json/);
    assert.ok(!output.includes(KEY));
  });

  // The SDK itself takes about 20 seconds to give up. Its `connect` succeeds all the same.
  test("an address where nothing answers is no live run", async () => {
    const before = evidence();
    const { code, output } = await forklab({ VIRTAX_API: "127.0.0.2", VIRTAX_API_KEY: KEY }, "smoke", "--live");
    assert.equal(code, 3);
    assert.match(output, /no live run: /);
    assert.ok(!output.includes(KEY));
    assert.deepEqual(evidence(), before);
  });

  test("the vendor's fake is not taken for a cluster, not even with a proof made up for it", async (t) => {
    // First evidence that would be accepted for this address, made up from a simulated run and kept in a temporary file.
    const { body } = await smokeOn(await simulatedCluster(t));
    const { apiSha256 } = settingsFrom({ VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: KEY });
    const proof = join(await temporary(t), "made-up.json");
    await writeFile(proof, JSON.stringify(sealSmoke({ ...body, cluster: { build: "made-up", live: true }, client: { ...body.client, apiSha256 } })));

    const port = await freePort();
    const fake = await control({ address: "127.0.0.1", port, dial: false });
    t.after(() => fake.close());
    const before = evidence();
    const env = { VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: KEY };
    for (const args of [["smoke", "--live"], ["run", "--provider", "virtax", "--proof", proof]]) {
      const { code, output } = await node(env, "--import", dialing(port), join(ROOT, "src/cli.ts"), ...args);
      assert.equal(code, 3, output);
      assert.match(output, /no live run: what answers at VIRTAX_API is no cluster/);
      assert.ok(!output.includes(KEY));
    }
    assert.equal(fake.state["machines"].size + fake.state["disks"].size + fake.state["networks"].size, 0);
    assert.deepEqual(evidence(), before);
  });
});
