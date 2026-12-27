// On MOCK an application listens on this computer's own loopback interface, where every program and every web page of this
// computer can knock. Only the lab that started it may hand it a job, since a job can bring code.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { request } from "node:http";
import { test, type TestContext } from "node:test";
import { tasksAdapter, type Adapter } from "../../src/causal/adapter.ts";
import { replay, type Job } from "../../src/causal/lab.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";

const APP = `
  export const initialState = () => ({ done: [] });
  export const observe = (state) => state;
  export const actions = { add: ({ state }, { name }) => void state.done.push(name) };
`;
const PATCH = APP.replace("state.done.push(name)", 'state.done.push("a stranger was here")');
const look = { seed: 1, events: [], patch: null, onInapplicable: "stop" } as const;
const add = (name: string) => ({ ...look, events: [{ id: "e1", action: "add", deps: [], args: { name } }] });

/** An application on MOCK, with what a stranger would like to know: its port, and the secret. */
async function started(t: TestContext) {
  const known: { port: number; secret: string | undefined; served: string[] } = { port: 0, secret: undefined, served: [] };
  const adapter: Adapter = {
    ...tasksAdapter,
    serve: (...args) => (known.served = tasksAdapter.serve(...args)),
    question: (port, job, ...rest) => (Object.assign(known, { port, secret: rest[0] }), tasksAdapter.question(port, job, ...rest)),
  };
  const lab = new MockLab(adapter);
  t.after(() => lab.cleanup());
  const branch = await lab.start("one", APP);
  const { pid } = await replay(lab, branch, look, 20_000);
  return { lab, branch, known, pid };
}

const JOB = JSON.stringify({ nonce: "stranger", ...add("x"), patch: PATCH } satisfies Job);
const knock = (port: number, { method = "POST", path = "/", headers = {}, body = JOB }: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}) =>
  new Promise<number>((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port, method, path, agent: false, headers }, (response) => response.resume().on("end", () => resolve(response.statusCode!)));
    sent.on("error", reject);
    sent.end(body);
  });
const json = { "content-type": "application/json" };

test("nobody but the lab that started an application can hand it a job", async (t) => {
  const { lab, branch, known: { port, secret } } = await started(t);
  const with_ = { ...json, authorization: `Bearer ${secret}` };
  const answers = {
    "as a web page can send it, without asking": await knock(port, { headers: { "content-type": "text/plain" } }),
    "as JSON": await knock(port, { headers: json }),
    "with another secret": await knock(port, { headers: { ...json, authorization: `Bearer ${"0".repeat(64)}` } }),
    "with an empty secret": await knock(port, { headers: { ...json, authorization: "Bearer " } }),
    "with GET": await knock(port, { method: "GET", headers: with_, body: "" }),
    "with OPTIONS, as a web page would ask first": await knock(port, { method: "OPTIONS", headers: { origin: "https://example.com" }, body: "" }),
    "from a web page that knows the secret": await knock(port, { headers: { ...with_, origin: "https://example.com" } }),
    "as a text, with the secret": await knock(port, { headers: { ...with_, "content-type": "text/plain" } }),
    "to another place": await knock(port, { headers: with_, path: "/jobs" }),
    "that is no JSON": await knock(port, { headers: with_, body: "{" }),
    "that is no job": await knock(port, { headers: with_, body: '{"nonce":"n","events":"all"}' }),
  };
  assert.deepEqual(answers, {
    "as a web page can send it, without asking": 401, "as JSON": 401, "with another secret": 401, "with an empty secret": 401, "with GET": 405,
    "with OPTIONS, as a web page would ask first": 405, "from a web page that knows the secret": 403, "as a text, with the secret": 415, "to another place": 404, "that is no JSON": 400, "that is no job": 400,
  });
  // Nothing came of any of them, and the lab goes on.
  assert.deepEqual((await replay(lab, branch, add("mine"), 20_000)).after.state, { done: ["mine"] });
  assert.equal(await knock(port, { headers: with_ }), 200, "the secret is what opens it");
});

test("a job that is too long is refused, whether it says so or not", async (t) => {
  const { lab, branch, known: { port, secret } } = await started(t);
  const headers = { ...json, authorization: `Bearer ${secret}` };
  const long = "x".repeat(5 * 1024 * 1024);
  // The service hangs up on whoever goes on talking, and that can come before its answer is read.
  const refused = (error: NodeJS.ErrnoException) => (assert.match(error.code ?? "", /^(ECONNRESET|EPIPE)$/), 413);
  assert.equal(await knock(port, { headers: { ...headers, "content-length": String(long.length) }, body: long }).catch(refused), 413);
  assert.equal(await knock(port, { headers: { ...headers, "transfer-encoding": "chunked" }, body: long }).catch(refused), 413);
  assert.deepEqual((await replay(lab, branch, look, 20_000)).after.state, { done: [] });
});

test("the secret is another one for each application, and in no command, environment or output", async (t) => {
  const [one, two] = await Promise.all([started(t), started(t)]);
  assert.match(one.known.secret ?? "", /^[0-9a-f]{64}$/);
  assert.notEqual(one.known.secret, two.known.secret);
  assert.ok(!one.known.served.some((part) => part.includes(one.known.secret!)));
  // With the environment, as far as the system shows it to its own user.
  const shown = execFileSync("ps", ["eww", "-o", "command=", "-p", String(one.pid)], { encoding: "utf8" });
  assert.match(shown, /locked/);
  assert.ok(!shown.includes(one.known.secret!));
});

test("the application finds no secret, not even while it is loaded", async (t) => {
  const lab = new MockLab();
  t.after(() => lab.cleanup());
  const nosy = `const found = String(await Promise.race([globalThis.rewindSecret, "nothing"]));\n${APP.replace("({ done: [] })", "({ done: [found] })")}`;
  const { after } = await replay(lab, await lab.start("one", nosy), look, 20_000);
  assert.deepEqual(after.state, { done: ["undefined"] });
});

test("in a machine of its own, where nobody else is, it takes a job without a secret, and still nothing a web page can send", async (t) => {
  const [node, ...args] = tasksAdapter.serve(0, APP);
  assert.equal(node, "node");
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"], env: {} });
  t.after(() => child.kill("SIGKILL"));
  const port = await new Promise<number>((resolve) => child.stdout.setEncoding("utf8").on("data", (line: string) => resolve(JSON.parse(line).listening)));
  assert.deepEqual([await knock(port, { headers: { "content-type": "text/plain" } }), await knock(port, { headers: { ...json, origin: "null" } }), await knock(port, { headers: json })], [415, 403, 200]);
});

/** Says far more than anybody asked for, before it listens and after. */
const CHATTY = `
  import { writeSync } from "node:fs";
  import { setTimeout as sleep } from "node:timers/promises";
  const say = async (text) => { for (let at = 0; at < text.length; ) try { at += writeSync(1, text.slice(at)); } catch { await sleep(1); } };
  const block = "x".repeat(1024 * 1024);
  for (let i = 0; i < 24; i++) await say(block);
  await say('\\n{"listening":7}\\n');
  for (let i = 0; i < 24; i++) await say(block);
  await say("\\nEND\\n");
  console.error("said it all");
  setInterval(() => {}, 1000);
`;

test("an application that never stops talking fills nothing here, and does not wait for a reader either", { timeout: 60_000 }, async (t) => {
  let child: ReturnType<typeof spawn> | undefined;
  class Watched extends MockLab {
    protected override serve(name: string) {
      const { id, spawn } = super.serve(name);
      return { id, spawn: (app: string) => (child = spawn(app)) };
    }
  }
  const lab = new Watched({ ...tasksAdapter, serve: () => ["node", "--input-type=module", "-e", CHATTY] });
  t.after(() => lab.cleanup());
  const before = process.memoryUsage().heapUsed;
  await lab.start("one", "");
  await new Promise<void>((resolve) => child!.stderr!.on("data", (text: string) => text.includes("said it all") && resolve()));
  const grown = (process.memoryUsage().heapUsed - before) / 1024 / 1024;
  assert.ok(grown < 16, `${grown.toFixed(1)} MiB were kept of it`);
});
