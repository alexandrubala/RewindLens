// What must not be in a snapshot is refused before a cluster hears of it, by the command as people type it, and once more by the
// code that talks to the cluster.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, readFile, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { VirtaxProvider } from "../../src/providers/virtax/virtax-provider.ts";
import { formatLabelled, labelledOn } from "../../src/providers/leftovers.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";
import { ROOT, temporary } from "../support/index.ts";
import { inventory } from "../support/simulated-cluster.ts";

const KEY = "canary-key-that-must-not-show";
const CANARY = ["gh", "p_", "CANARYcanary0123456789CANARYcanary0123456789"].join("");

/** A place that only counts who comes. */
async function counted(t: TestContext) {
  let came = 0;
  const server = createServer((socket) => (came++, socket.destroy()));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { address: `127.0.0.1:${(server.address() as AddressInfo).port}`, came: () => came };
}

test("a trace with a secret or with undeclared data never reaches the cluster", { timeout: 60_000 }, async (t) => {
  const [cluster, directory] = await Promise.all([counted(t), temporary(t)]);
  const recorded = JSON.parse(await readFile(join(ROOT, "fixtures/incidents/checkout/trace.json"), "utf8"));
  const [first, ...rest] = recorded.events;
  const traces = {
    token: { ...recorded, synthetic: true, events: [{ ...first, args: { ...first.args, note: `see ${CANARY}` } }, ...rest] },
    named: { ...recorded, synthetic: true, events: [{ ...first, args: { ...first.args, password: "canary-word" } }, ...rest] },
    key: { ...recorded, title: `with ${KEY}` },
    undeclared: { ...recorded, title: "from last Tuesday" },
  };
  await Promise.all(Object.entries(traces).map(([name, trace]) => writeFile(join(directory, `${name}.json`), JSON.stringify(trace))));
  await cp(join(ROOT, "candidates"), join(directory, "candidates"), { recursive: true });
  const { VIRTAX_API: _api, VIRTAX_API_KEY: _key, ...env } = process.env;
  const cli = (...args: string[]) =>
    new Promise<{ code: unknown; output: string }>((resolve) =>
      execFile(process.execPath, [join(ROOT, "src/cli.ts"), ...args], { cwd: ROOT, env: { ...env, VIRTAX_API: cluster.address, VIRTAX_API_KEY: KEY, VIRTAX_PLAINTEXT: "loopback", REWIND_DATA: join(directory, "data") } }, (error, stdout, stderr) =>
        resolve({ code: error?.code ?? 0, output: stdout + stderr })),
    );
  const on = ["--provider", "virtax", "--proof", join(directory, "none.json")];
  const trace = (name: string) => ["--trace", join(directory, `${name}.json`)];
  await Promise.all(([
    [["diagnose", ...on, ...trace("token"), "--own-data"], /the trace holds what looks like a token of GitHub/],
    [["reproduce", ...on, ...trace("named"), "--own-data"], /the trace has a value under the name events\[0\]\.args\.password/],
    [["diagnose", ...on, ...trace("key"), "--own-data"], /the trace holds what looks like the key of the cluster/],
    [["diagnose", ...on, ...trace("undeclared")], /nobody has declared that the data of the trace of checkout is made up/],
    [["run", ...on, "--candidates", join(directory, "candidates")], /nobody has declared that the data of the candidates in/],
    [["diagnose", ...on, "--image", "registry.example/app:1?token=" + CANARY], /the image reference holds what looks like/],
    // With the word it goes on to the next question, which is the proof.
    [["diagnose", ...on, ...trace("undeclared"), "--own-data"], /cannot read .*none\.json/],
    [["diagnose", "--own-data"], /--own-data goes with --provider virtax/],
  ] as const).map(async ([args, reason]) => {
    const { code, output } = await cli(...args);
    assert.equal(code, 2, output);
    assert.match(output, reason);
    for (const secret of [CANARY, KEY, "canary-word"]) assert.ok(!output.includes(secret), args.join(" "));
  }));
  assert.equal(cluster.came(), 0);
});

test("the code that talks to the cluster refuses a secret too, before anything is made for it", { timeout: 60_000 }, async (t) => {
  const { client } = await faultyCluster(t);
  const run = new VirtaxRun({ client, cluster: "vendor-fake", runId: "run-1", waitMs: 5000, secrets: [KEY] });
  for (const command of [["node", "-e", `connect("${CANARY}")`], ["sh", "-c", `echo ${Buffer.from(KEY).toString("hex")}`]]) {
    await assert.rejects(run.boot("source", DEFAULT_IMAGE, command), (error: Error) => /the command of machine source holds what looks like/.test(error.message) && !error.message.includes(CANARY));
  }
  assert.deepEqual(await inventory(client), []);
  const provider = new VirtaxProvider({ client, cluster: "vendor-fake", image: DEFAULT_IMAGE, runId: "run-2", waitMs: 5000, secrets: [KEY] });
  await assert.rejects(provider.provision("source", new Map([["app/settings.mjs", new TextEncoder().encode(`export const token = "${CANARY}"`)]])), /the file app\/settings\.mjs holds what looks like a token of GitHub/);
  const machine = await run.boot("other", DEFAULT_IMAGE, ["sleep", "infinity"]);
  await assert.rejects(run.exec(machine, ["cat"], { input: `x ${KEY}`, timeoutMs: 1000 }), /the input of a command for machine \w+ holds what looks like the key of the cluster/);
  await Promise.all([run.cleanup(), provider.cleanup()]);
  assert.deepEqual(await inventory(client), []);
});

test("everything of a run says until when it was needed, and what is overdue is named", { timeout: 60_000 }, async (t) => {
  const { client } = await faultyCluster(t);
  const run = new VirtaxRun({ client, cluster: "vendor-fake", runId: "run-1", waitMs: 5000, expires: "2026-12-28T10:00:00.000Z" });
  await run.capture(await run.boot("source", DEFAULT_IMAGE, ["sleep", "infinity"]), "point");
  const found = await labelledOn(client, "forklab-run");
  assert.ok(found.length >= 4 && found.every(({ expires }) => expires === "2026-12-28T10:00:00.000Z"));
  const text = (now: string) => formatLabelled(found, "the cluster", "forklab-run", new Date(now));
  assert.ok(!text("2026-12-28T09:59:00Z").includes("OVERDUE"));
  assert.equal(text("2026-12-28T10:01:00Z").split("OVERDUE since 2026-12-28T10:00:00.000Z").length, found.length + 1);
  await run.cleanup();
});
