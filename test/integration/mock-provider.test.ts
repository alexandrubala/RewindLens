import assert from "node:assert/strict";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { MockProvider } from "../../src/providers/mock/mock-provider.ts";
import { mock, temporary } from "../support/index.ts";

const text = (value: string) => Buffer.from(value);
const script = (code: string) => ["node", "--input-type=module", "-e", code];
const files = new Map([["app/a.txt", text("captured")]]);
const timeoutMs = 20_000;

test("the mock never claims to be live or to hold memory", async (t) => {
  const { info } = await mock(t);
  assert.equal(info.live, false);
  assert.equal(info.capturesMemory, false);
  assert.match(info.label, /^MOCK/);
});

test("a point keeps the captured moment, whatever its source and forks do later", async (t) => {
  const provider = await mock(t);
  const source = await provider.provision("source", files);
  const captured = await provider.evidence(source);
  const point = await provider.capture(source, "incident");

  await provider.write(source, new Map([["app/a.txt", text("source moved on")]]));
  const one = await provider.fork(point, "one");
  assert.deepEqual(await provider.evidence(one), captured);

  const ran = await provider.exec(one, { command: script(`import fs from "node:fs"; fs.writeFileSync("app/a.txt", "one"); fs.writeFileSync("b.txt", "one")`), timeoutMs });
  assert.equal(ran.code, 0, ran.stderr);
  const two = await provider.fork(point, "two");
  assert.deepEqual(await provider.evidence(two), captured);
  assert.deepEqual((await provider.evidence(one)).entries.map(({ path }) => path), ["app/a.txt", "b.txt"]);
});

test("a command can reach neither another branch, nor the project, nor the caller's environment, nor a shell", async (t) => {
  const provider = await mock(t);
  const source = await provider.provision("source", files);
  const point = await provider.capture(source, "incident");
  const one = await provider.fork(point, "one");
  const two = await provider.fork(point, "two");
  const before = await provider.evidence(two);
  process.env["FORKLAB_TEST_CANARY"] = "must stay outside";
  t.after(() => delete process.env["FORKLAB_TEST_CANARY"]);

  const { stdout, stderr } = await provider.exec(one, {
    command: script(`
      import fs from "node:fs"; import { execFileSync } from "node:child_process";
      const tried = (work) => { try { work(); return "allowed"; } catch (error) { return error.code; } };
      console.log(JSON.stringify({
        own: tried(() => fs.readFileSync("app/a.txt")),
        readSibling: tried(() => fs.readFileSync("../${two.id}/app/a.txt")),
        writeSibling: tried(() => fs.writeFileSync("../${two.id}/app/a.txt", "x")),
        writePoint: tried(() => fs.writeFileSync("../${point.id}/app/a.txt", "x")),
        readProject: tried(() => fs.readFileSync(${JSON.stringify(join(import.meta.dirname, "../../package.json"))})),
        shell: tried(() => execFileSync("/bin/echo")),
        canary: process.env.FORKLAB_TEST_CANARY ?? "absent",
      }));`),
    timeoutMs,
  });
  const denied = "ERR_ACCESS_DENIED";
  assert.deepEqual(JSON.parse(stdout || "null"), {
    own: "allowed", readSibling: denied, writeSibling: denied, writePoint: denied, readProject: denied, shell: denied, canary: "absent",
  }, stderr);
  assert.deepEqual(await provider.evidence(two), before);
});

test("exec passes input, exit code and both outputs, and ends what runs or writes too long", async (t) => {
  const provider = await mock(t);
  const machine = await provider.provision("source", files);
  const echoed = await provider.exec(machine, {
    command: script(`import fs from "node:fs"; process.stdout.write(fs.readFileSync(0)); console.error("careful"); process.exitCode = 7;`),
    input: "héllo",
    timeoutMs,
  });
  assert.deepEqual(echoed, { code: 7, stdout: "héllo", stderr: "careful\n", timedOut: false });

  const stuck = await provider.exec(machine, { command: script("while (true);"), timeoutMs: 400 });
  assert.equal(stuck.timedOut, true);
  assert.equal(stuck.code, null);

  const noisy = await provider.exec(machine, { command: script(`const more = () => process.stdout.write("x".repeat(65536), more); more();`), timeoutMs });
  assert.equal(noisy.code, null);
  assert.equal(noisy.timedOut, false);
  assert.match(noisy.stderr, /wrote more than/);

  const greedy = await provider.exec(machine, { command: script("const kept = []; while (true) kept.push(new Array(1e5).fill(0));"), timeoutMs });
  assert.notEqual(greedy.code, 0);
  assert.equal(greedy.timedOut, false);
  assert.match(greedy.stderr, /heap out of memory/);

  await assert.rejects(provider.exec(machine, { command: ["sh", "-c", "true"], timeoutMs }), /only runs "node"/);
});

test("writes that leave the workspace are refused before anything is written", async (t) => {
  const provider = await mock(t);
  const machine = await provider.provision("source", files);
  const before = await provider.evidence(machine);
  await assert.rejects(provider.write(machine, new Map([["new.txt", text("x")], ["../escape.txt", text("x")]])), /unsafe path/);
  assert.deepEqual(await provider.evidence(machine), before);
});

test("cleanup removes what the provider made and nothing beside it, once", async (t) => {
  const base = await temporary(t);
  await writeFile(join(base, "not-ours.txt"), "keep");
  const provider = await MockProvider.create(base);
  const neighbour = await MockProvider.create(base);
  const kept = await neighbour.provision("source", files);
  const source = await provider.provision("source", files);
  const point = await provider.capture(source, "incident");
  const fork = await provider.fork(point, "one");

  assert.deepEqual(await provider.cleanup(), { removed: [source.id, point.id, fork.id], left: [] });
  assert.deepEqual(await provider.cleanup(), { removed: [], left: [] });
  assert.equal((await readdir(base)).length, 2);
  assert.equal((await neighbour.evidence(kept)).entries.length, 1);
  await assert.rejects(provider.provision("again", files), /cleaned up/);
});
