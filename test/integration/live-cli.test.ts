// The commands that need a cluster, where there is none: they have to refuse, say why, and never show the key. The only
// addresses used are this computer's own.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createSecureServer } from "node:http2";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { control, type Control, type ControlOptions } from "virtax/testing";
import { settingsFrom } from "../../src/live/settings.ts";
import { sealSmoke } from "../../src/live/smoke.ts";
import { anotherPort, selfSigned } from "../support/another-port.ts";
import { DATA, ROOT, temporary } from "../support/index.ts";
import { simulatedCluster, smokeOn } from "../support/simulated-cluster.ts";

const KEY = "canary-key-that-must-not-show";
const HERE = { VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: KEY, VIRTAX_PLAINTEXT: "loopback" };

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
  const { VIRTAX_API: _api, VIRTAX_API_KEY: _key, VIRTAX_PLAINTEXT: _plain, ...rest } = process.env;
  const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...rest, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const code = await new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
  return { code, output };
}

/** Where smoke tests on a cluster leave their evidence. Refused ones must leave none. */
const evidence = () => (existsSync(join(DATA, "live")) ? readdirSync(join(DATA, "live")).sort() : []);

/** The vendor's fake at a port that it takes by itself. One that is looked for first can be somebody else's by the time it is used. */
async function fakeCluster(t: TestContext, options: Pick<ControlOptions, "handlers"> = {}): Promise<{ readonly fake: Control; readonly port: number }> {
  const fake = await control({ address: "127.0.0.1", port: 0, dial: false, ...options });
  t.after(() => fake.close());
  return { fake, port: fake.server.port };
}

describe("commands that need a cluster", { concurrency: true }, () => {
  test("nothing starts without --live, both variables, and a proof", async (t) => {
    const env = HERE;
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
      node(HERE, ...cli, "smoke", "--live"),
    ]);
    assert.equal(demo.code, 0, demo.output);
    assert.match(demo.output, /accepted: root-cause/);
    assert.equal(smoke.code, 2, smoke.output);
    assert.match(smoke.output, /SDK is not installed\. Run: npm ci/);
  });

  test("the key is taken out of an error that repeats it", async () => {
    const { code, output } = await forklab(HERE, "run", "--provider", "virtax", "--proof", `/nowhere/${KEY}.json`);
    assert.equal(code, 2);
    assert.match(output, /cannot read \/nowhere\/\[redacted\]\.json/);
    assert.ok(!output.includes(KEY));
  });

  // The SDK itself takes about 20 seconds to give up. Its `connect` succeeds all the same.
  test("an address where nothing answers is no live run", async () => {
    const before = evidence();
    const { code, output } = await forklab({ ...HERE, VIRTAX_API: "127.0.0.2" }, "smoke", "--live");
    assert.equal(code, 3);
    assert.match(output, /no live run: /);
    assert.ok(!output.includes(KEY));
    assert.deepEqual(evidence(), before);
  });

  test("a cluster that repeats the key, a token and control characters gets none of them onto the screen, and its code stays", async (t) => {
    const refuse = () => { throw Object.assign(new Error("no"), { code: 7, details: `denied for ${KEY}, token=canary-token \u001b[2J` }); };
    const { port } = await fakeCluster(t, { handlers: { "Cluster.Version": refuse } });
    const { code, output } = await node(HERE, "--import", anotherPort(port), join(ROOT, "src/cli.ts"), "leftovers", "--provider", "virtax");
    assert.equal(code, 3, output);
    assert.match(output, /no live run: denied for \[redacted\], token=\[redacted\] .*\(cluster\.version: refused, forbidden\/unlisted, 1 attempt, \d+ ms\)/);
    assert.ok(!/canary|\u001b/.test(output), output);
  });

  test("a key does not leave as plain text unless that is asked for, and is said when it is", async (t) => {
    const { fake, port } = await fakeCluster(t);
    const cli = (env: Record<string, string>) => node({ VIRTAX_API_KEY: KEY, ...env }, "--import", anotherPort(port), join(ROOT, "src/cli.ts"), "leftovers", "--provider", "virtax");
    for (const [env, why] of [
      [{ VIRTAX_API: "127.0.0.1" }, /has no https:\/\/, so the key and everything else would go there as plain text/],
      [{ VIRTAX_API: "203.0.113.10", VIRTAX_PLAINTEXT: "private" }, /is for private addresses, and VIRTAX_API is not one\. Nothing was sent there/],
      [{ VIRTAX_API: "10.1.2.3", VIRTAX_PLAINTEXT: "loopback" }, /is for an address of this computer/],
      [{ VIRTAX_API: "127.0.0.1", VIRTAX_PLAINTEXT: "yes" }, /takes loopback or private/],
      [{ VIRTAX_API: "http://127.0.0.1", VIRTAX_PLAINTEXT: "loopback" }, /no other kind of address/],
      [{ VIRTAX_API: "127.0.0.1", VIRTAX_PLAINTEXT: "loopback", https_proxy: "http://127.0.0.1:9" }, /a proxy would read the key/],
      [{ VIRTAX_API: "https://virtax.example", VIRTAX_PLAINTEXT: "private" }, /does nothing for an address with https/],
      [{ VIRTAX_API: "https://virtax.example", NODE_TLS_REJECT_UNAUTHORIZED: "0" }, /would send the key to whoever answers/],
    ] as [Record<string, string>, RegExp][]) {
      const { code, output } = await cli(env);
      assert.deepEqual([code, why.test(output), output.includes(KEY)], [2, true, false], output);
    }
    assert.deepEqual(fake.server.calls, []);
    const allowed = await cli({ VIRTAX_API: "127.0.0.1", VIRTAX_PLAINTEXT: "loopback" });
    assert.match(allowed.output, /^NOT ENCRYPTED {2}the key and everything else go to VIRTAX_API as plain text, since VIRTAX_PLAINTEXT=loopback says that it is this computer/);
    assert.ok(fake.server.calls.length > 0);
  });

  test("with https the key waits for a certificate that this computer trusts", async (t) => {
    const { path, cert, key } = selfSigned(await temporary(t));
    const heard: string[] = [];
    const server = createSecureServer({ cert, key });
    server.on("stream", (stream, headers) => {
      heard.push(String(headers.authorization));
      stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "12" }, { endStream: true });
    });
    await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
    t.after(() => server.close());
    const { port } = server.address() as AddressInfo;
    const cli = (env: Record<string, string>) => node({ VIRTAX_API: "https://localhost", VIRTAX_API_KEY: KEY, ...env }, "--import", anotherPort(port), join(ROOT, "src/cli.ts"), "leftovers", "--provider", "virtax");
    const refused = await cli({});
    assert.equal(refused.code, 3, refused.output);
    assert.match(refused.output, /shows a certificate that is not trusted here/);
    assert.deepEqual(heard, []);
    // The same server, once its certificate is trusted: now the key goes there, and only now.
    const trusted = await cli({ NODE_EXTRA_CA_CERTS: path });
    assert.doesNotMatch(trusted.output, /certificate|NOT ENCRYPTED/);
    assert.deepEqual([...new Set(heard)], [`Bearer ${KEY}`]);
    assert.ok(!trusted.output.includes(KEY));
  });

  test("a control node cannot lead the key to an address that was not allowed", async (t) => {
    // It says that its leader is elsewhere. The SDK would call there with the key, as soon as something answers.
    const { port } = await fakeCluster(t, { handlers: { "Cluster.Nodes": () => ({ controls: [{ name: "one", at: "203.0.113.10" }], leader: "one" }), "Cluster.Version": () => ({ build: "made-up" }) } });
    const asked = `data:text/javascript,${encodeURIComponent(`
      import dns from "node:dns/promises";
      import { syncBuiltinESMExports } from "node:module";
      import net from "node:net";
      const connect = net.connect;
      net.connect = (...args) => { console.error("DIALS " + (args[0].host ?? args[0].path)); return connect(...args); };
      syncBuiltinESMExports();
    `)}`;
    const { code, output } = await node(HERE, "--import", asked, "--import", anotherPort(port), join(ROOT, "src/cli.ts"), "leftovers", "--provider", "virtax");
    assert.equal(code, 0, output);
    assert.match(output, /DIALS 127\.0\.0\.1/);
    assert.doesNotMatch(output, /203\.0\.113\.10/);
  });
});

/**
 * Not beside the others. It is the only one here with a client in this very process, for a simulated smoke test, and whenever any
 * fake of `virtax/testing` 0.1.21 is closed, all clients of its process are sent to the real address again, also where that fake
 * was begun with `dial: false`. So whether this one reached its own depended on when its neighbours ended.
 */
test("the vendor's fake is not taken for a cluster, not even with a proof made up for it", async (t) => {
  // First evidence that would be accepted for this address, made up from a simulated run and kept in a temporary file.
  const { body } = await smokeOn(await simulatedCluster(t));
  const { apiSha256 } = settingsFrom(HERE);
  const proof = join(await temporary(t), "made-up.json");
  await writeFile(proof, JSON.stringify(sealSmoke({ ...body, cluster: { build: "made-up", live: true }, client: { ...body.client, apiSha256 } })));

  const { fake, port } = await fakeCluster(t);
  const before = evidence();
  const env = HERE;
  for (const args of [["smoke", "--live"], ["run", "--provider", "virtax", "--proof", proof]]) {
    const { code, output } = await node(env, "--import", anotherPort(port), join(ROOT, "src/cli.ts"), ...args);
    assert.equal(code, 3, output);
    assert.match(output, /no live run: what answers at VIRTAX_API is no cluster/);
    assert.ok(!output.includes(KEY));
  }
  assert.equal(fake.state["machines"].size + fake.state["disks"].size + fake.state["networks"].size, 0);
  assert.deepEqual(evidence(), before);
});
