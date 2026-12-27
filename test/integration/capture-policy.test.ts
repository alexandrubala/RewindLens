// What must not be in a snapshot is refused before a cluster hears of it, by the command as people type it, and once more by the
// code that talks to the cluster.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { httpPostgres } from "../../src/adapters/http-postgres/adapter.ts";
import { adapterOf } from "../../src/causal/adapter.ts";
import { loadCandidates } from "../../src/experiment/candidate.ts";
import { incidentIds, incidentOf } from "../../src/incidents/index.ts";
import { assertMayBeCaptured, preflight } from "../../src/live/capture-policy.ts";
import { GUEST_IMAGE } from "../../src/live/images.ts";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { runSmoke, SMOKE_CONTENTS } from "../../src/live/smoke.ts";
import { VirtaxLab } from "../../src/providers/virtax/virtax-lab.ts";
import { eventStream } from "../../src/experiment/events.ts";
import { identify } from "../../src/live/connection.ts";
import { VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { VirtaxProvider } from "../../src/providers/virtax/virtax-provider.ts";
import { formatLabelled, labelledOn } from "../../src/providers/leftovers.ts";
import { anotherPort } from "../support/another-port.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";
import { ROOT, temporary } from "../support/index.ts";
import { inventory } from "../support/simulated-cluster.ts";

const KEY = "canary-key-that-must-not-show";
const CANARY = ["gh", "p_", "CANARYcanary0123456789CANARYcanary0123456789"].join("");

/** Made up, and like no known form of a key. */
const WORD = "synthetic-demo-credential";
const OPAQUE = "vermilion otter 7 lantern";
const PERSON = "Ilinca Exemplu, Strada Inventata 12, Orasul Mic";

/** A place that only counts who comes. */
async function counted(t: TestContext, onCome = () => {}) {
  let came = 0;
  const server = createServer((socket) => (came++, socket.destroy(), onCome()));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address() as AddressInfo;
  return { address: `127.0.0.1:${port}`, port, came: () => came };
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
    raw: { ...recorded, synthetic: true, events: [{ ...first, args: { ...first.args, note: `DB_PASSWORD=${WORD}` } }, ...rest] },
    // What no search finds: a word without a form under a name that says nothing, and somebody's name and address. Made up, both.
    opaque: { ...recorded, synthetic: true, events: [{ ...first, args: { ...first.args, note: OPAQUE } }, ...rest] },
    person: { ...recorded, synthetic: true, events: [{ ...first, args: { ...first.args, note: PERSON } }, ...rest] },
    part: { ...recorded, synthetic: true, events: [{ ...first, deps: [] }] },
    inside: { ...recorded, synthetic: true, events: [{ ...first, args: { ...first.args, note: JSON.stringify({ apiKey: WORD }) } }, ...rest] },
  };
  await Promise.all(Object.entries(traces).map(([name, trace]) => writeFile(join(directory, `${name}.json`), JSON.stringify(trace))));
  await cp(join(ROOT, "candidates"), join(directory, "candidates"), { recursive: true });
  const candidate = async (id: string, path: string, text: string) => {
    await mkdir(join(directory, id, id), { recursive: true });
    await writeFile(join(directory, id, id, "candidate.json"), JSON.stringify({ id, title: "t", hypothesis: "h", provenance: { kind: "fixture", note: "n" }, files: [{ path, from: "it" }] }));
    await writeFile(join(directory, id, id, "it"), text);
    return ["--candidates", join(directory, id), "--own-data"];
  };
  const [dotenv, settings, named] = await Promise.all([candidate("dotenv", "app/settings.txt", `DB_PASSWORD=${WORD}\n`), candidate("settings", "app/settings.json", `{"apiKey":"${WORD}"}`), candidate("named", "app/.env", "PORT=1")]);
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
    [["diagnose", ...on, ...trace("raw"), "--own-data"], /the trace has a value under the name DB_PASSWORD, in events\[0\]\.args\.note/],
    [["diagnose", ...on, ...trace("inside"), "--own-data"], /the trace has a value under the name apiKey, in events\[0\]\.args\.note/],
    [["run", ...on, ...dotenv], /the candidate dotenv: app\/settings\.txt has a value under the name DB_PASSWORD/],
    [["run", ...on, ...settings], /the candidate settings: app\/settings\.json has a value under the name apiKey/],
    [["run", ...on, ...named], /app\/\.env is a file that programs keep secrets in\. It was not read/],
    [["diagnose", ...on, "--image", "registry.example/app", "--own-data"], /none of the images that are known here[^]*--own-image/],
    [["run", ...on, "--image", "node:22-alpine"], /none of the images that are known here/],
    [["reproduce", ...on, "--incident", "orders", "--image", GUEST_IMAGE.replace(/@.*/, ":latest")], /none of the images that are known here/],
    [["diagnose", ...on, ...trace("undeclared"), "--own-image"], /nobody has declared that the data of the trace of checkout is made up/],
    // No word helps: it does not get as far as the next question, which is the proof.
    [["diagnose", ...on, "--image", "registry.example/app", "--own-image"], /none of the images that are known here[^]*--own-image does not change that/],
    [["diagnose", ...on, "--own-image"], /--own-image is not taken for a cluster any more/],
    [["diagnose", ...on, "--own-data"], /--own-data is not taken for a cluster any more/],
    [["diagnose", ...on, ...trace("opaque")], /the trace is not, to the letter, something that was read here/],
    [["reproduce", ...on, ...trace("person")], /the trace is not, to the letter, something that was read here/],
    [["benchmark", ...on, ...trace("opaque")], /the trace is not, to the letter, something that was read here/],
    [["diagnose", ...on, ...trace("part")], /cannot read .*none\.json/],
    [["reproduce", ...on, "--incident", "orders", "--image", GUEST_IMAGE], /cannot read .*none\.json/],
    [["diagnose", ...on, ...trace("undeclared"), "--own-data"], /nobody has declared that the data of the trace of checkout is made up/],
    [["diagnose", "--own-data"], /--own-data goes with --provider virtax/],
    [["diagnose", "--own-image"], /--own-image goes with --provider virtax/],
  ] as const).map(async ([args, reason]) => {
    const { code, output } = await cli(...args);
    assert.equal(code, 2, output);
    assert.match(output, reason);
    for (const secret of [CANARY, KEY, "canary-word", WORD, OPAQUE, PERSON]) assert.ok(!output.includes(secret), args.join(" "));
  }));
  assert.equal(cluster.came(), 0);
});

test("a smoke test decides on its image before it calls the cluster at all", { timeout: 60_000 }, async (t) => {
  const done = new AbortController();
  const [cluster, control, directory] = await Promise.all([counted(t), counted(t, () => done.abort()), temporary(t)]);
  const { VIRTAX_API: _api, VIRTAX_API_KEY: _key, ...env } = process.env;
  const smoke = (port: number, args: string[], signal?: AbortSignal) =>
    new Promise<{ code: unknown; output: string }>((resolve) =>
      execFile(process.execPath, ["--import", anotherPort(port), join(ROOT, "src/cli.ts"), "smoke", "--live", ...args], { cwd: ROOT, ...(signal === undefined ? {} : { signal }), env: { ...env, VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: KEY, VIRTAX_PLAINTEXT: "loopback", REWIND_DATA: join(directory, "data") } }, (error, stdout, stderr) =>
        resolve({ code: error?.code ?? 0, output: stdout + stderr })),
    );
  await Promise.all(([
    [["--image", `registry.example/app:${KEY}`, "--own-image"], /the image reference holds what looks like the key of the cluster/],
    [["--image", `registry.example/${Buffer.from(KEY).toString("hex")}`, "--own-image"], /the image reference holds what looks like the key of the cluster/],
    [["--image", `registry.example/app:1?token=${CANARY}`, "--own-image"], /the image reference holds what looks like a token of GitHub/],
    [["--image", `https://app:${WORD}@registry.example/app`, "--own-image"], /the image reference holds what looks like an address with a password/],
    [["--image", `app:${WORD}@registry.example/app`, "--own-image"], /is no image reference/],
    [["--image", "registry.example/app"], /none of the images that are known here[^]*--own-image/],
    [["--image", "public.ecr.aws/docker/library/node:22-alpine"], /none of the images that are known here/],
    [["--image", DEFAULT_IMAGE.replace(/.$/, "1")], /none of the images that are known here/],
    [["--image", "registry.example/app", "--own-data"], /--own-data belongs to/],
  ] as const).map(async ([args, reason]) => {
    const { code, output } = await smoke(cluster.port, [...args]);
    assert.equal(code, 2, output);
    assert.match(output, reason);
    for (const secret of [CANARY, KEY, WORD]) assert.ok(!output.includes(secret), args.join(" "));
  }));
  assert.equal(cluster.came(), 0);
  // The counter does count: with an image that is known here the same command calls.
  await smoke(control.port, [], done.signal);
  assert.ok(control.came() > 0);
});

test("what this repository sends passes the same check, for every incident and for the smoke test", async () => {
  const allow = { key: KEY };
  assert.equal(preflight(SMOKE_CONTENTS, DEFAULT_IMAGE, allow).data, "declared-synthetic");
  for (const id of incidentIds) {
    const words = adapterOf(incidentOf(id)).serve(8080, incidentOf(id).app);
    assert.equal(preflight({ own: null, parts: [{ what: id, text: words.join("\n"), words }] }, GUEST_IMAGE, allow).image, "test", id);
  }
});

test("an application of somebody's own is refused for what its configuration and its files hold", { timeout: 60_000 }, async (t) => {
  const { client } = await faultyCluster(t);
  const from = join(ROOT, "fixtures/incidents/orders");
  const shop = async (change: (config: any) => void, files: Record<string, string> = {}) => {
    const directory = join(await temporary(t), "shop");
    await cp(from, directory, { recursive: true });
    const config = JSON.parse(await readFile(join(from, "adapter.json"), "utf8"));
    change(config);
    await writeFile(join(directory, "adapter.json"), JSON.stringify(config));
    for (const [name, text] of Object.entries(files)) await writeFile(join(directory, name), text);
    return directory;
  };
  const add = (name: string) => (config: any) => config.app.files.push(name);
  for (const [directory, why] of [
    [await shop(add("settings.json"), { "settings.json": `{"apiKey":"${WORD}"}` }), /has a value under the name apiKey, in files\.settings\.json/],
    [await shop(add("settings.txt"), { "settings.txt": `DB_PASSWORD=${WORD}\n` }), /has a value under the name DB_PASSWORD, in files\.settings\.txt/],
    [await shop((config) => config.app.command.push(`--password=${WORD}`)), /has a value under the name --password/],
    [await shop((config) => (Object.values<any>(config.actions).find(({ request }) => request !== undefined).body = { password: WORD })), /has a value under the name actions\.[\w.-]+\.body\.password/],
  ] as const) {
    const { adapter, app } = httpPostgres(directory);
    const words = adapter.serve(8080, app);
    const safe = (error: Error) => why.test(error.message) && !error.message.includes(WORD);
    assert.throws(() => assertMayBeCaptured({ own: null, parts: [{ what: "the application", text: words.join("\n"), words }] }, { key: KEY }), safe);
    // And once more by the code that talks to the cluster, whoever calls it.
    const lab = new VirtaxLab({ client, cluster: "vendor-fake", image: GUEST_IMAGE, adapter, runId: "own", waitMs: 5000, secrets: [KEY] });
    await assert.rejects(new VirtaxRun({ client, cluster: "vendor-fake", runId: "run-1", waitMs: 5000 }).boot("source", GUEST_IMAGE, words), safe);
    await lab.cleanup();
  }
  // Refused by its name, and not read: nobody may read this one, and that is not what is said.
  const locked = await shop(add(".env"), { ".env": `DB_PASSWORD=${WORD}` });
  await chmod(join(locked, ".env"), 0o000);
  assert.throws(() => httpPostgres(locked), /"\.env", a file that programs keep secrets in\. .*It was not read/);
  await chmod(join(locked, ".env"), 0o600);
  assert.deepEqual(await inventory(client), []);
});

test("an image whose environment holds a secret starts no machine, as far as the cluster says what is in it", { timeout: 60_000 }, async (t) => {
  for (const [defaults, why] of [
    [{ env: { PATH: "/bin", DB_PASSWORD: WORD } }, /has a value under the name DB_PASSWORD/],
    [{ env: { SETTINGS: JSON.stringify({ apiKey: WORD }) } }, /has a value under the name apiKey, in SETTINGS/],
    [{ env: { NOTE: `x ${KEY}` } }, /holds what looks like the key of the cluster/],
    [{ args: ["--token", WORD] }, /has a value under the name --token/],
  ] as const) {
    const { client } = await faultyCluster(t);
    const oci = async (...given: Parameters<typeof client.image.oci>) => {
      const from = await client.image.oci(...given);
      return { ...from, defaults: { ...from.defaults, ...defaults } };
    };
    const image = new Proxy(client.image, { get: (target, name) => (name === "oci" ? oci : Reflect.get(target, name)) });
    const altered = new Proxy(client, { get: (target, name) => (name === "image" ? image : Reflect.get(target, name)) });
    const safe = (message: string) => why.test(message) && /No machine was started from it/.test(message) && !message.includes(WORD) && !message.includes(KEY);
    const run = new VirtaxRun({ client: altered, cluster: "vendor-fake", runId: "run-1", waitMs: 5000, secrets: [KEY] });
    await assert.rejects(run.boot("source", "registry.example/app", ["sleep", "infinity"]), (error: Error) => safe(error.message));
    await assert.rejects(run.imageDisk("pristine", "registry.example/app"), (error: Error) => safe(error.message));
    assert.deepEqual((await inventory(client)).filter((id: string) => id.startsWith("mch_")), []);
    assert.deepEqual((await run.cleanup()).left, []);
    // The smoke test says so in its evidence, and passes on nothing.
    const events: unknown[] = [];
    const body = await runSmoke({ connection: await identify(altered, "0".repeat(64)), runId: "smoke-1", image: DEFAULT_IMAGE, secrets: [KEY], waitMs: 5000, emit: eventStream({ runId: "smoke-1", provider: { kind: "virtax", label: "SIMULATED", live: false, capturesMemory: false } }, [(event) => void events.push(event)]) });
    assert.ok(safe(body.error ?? ""), body.error ?? "no error");
    assert.deepEqual([body.outcome, body.probes, body.cleanup.left], ["failed", [], []]);
    assert.ok(!JSON.stringify([body, events]).includes(WORD));
    assert.deepEqual(await inventory(client), []);
  }
});

test("a file that keeps secrets goes into no machine, whatever is in it", { timeout: 60_000 }, async (t) => {
  const { client } = await faultyCluster(t);
  const provider = new VirtaxProvider({ client, cluster: "vendor-fake", image: DEFAULT_IMAGE, runId: "run-1", waitMs: 5000 });
  for (const [path, text, why] of [["app/.env", "PORT=1", /the file app\/\.env is one that programs keep secrets in/], ["app/settings.json", `{"apiKey":"${WORD}"}`, /the file app\/settings\.json has a value under the name apiKey/]] as const) {
    await assert.rejects(provider.provision("source", new Map([[path, new TextEncoder().encode(text)]])), (error: Error) => why.test(error.message) && !error.message.includes(WORD));
  }
  // Before there was a machine for it, and not after.
  assert.deepEqual(await inventory(client), []);
  assert.ok((await loadCandidates(join(ROOT, "candidates"))).length > 0);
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
