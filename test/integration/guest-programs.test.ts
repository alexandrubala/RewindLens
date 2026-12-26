// The two programs that run inside machines, here as real Node processes on this computer. No machine, no fork.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ROOT, temporary } from "../support/index.ts";

const program = (name: string) => readFileSync(join(ROOT, "fixtures/smoke", name), "utf8");
const inline = (source: string, ...args: string[]) => ["--input-type=module", "-e", source, ...args];

async function listening(t: TestContext): Promise<{ server: Server; port: number }> {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { server, port: (server.address() as AddressInfo).port };
}

async function freePort(t: TestContext): Promise<number> {
  const { server, port } = await listening(t);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function probe(job: Record<string, unknown>): Promise<{ code: number | null; stderr: string; found: any }> {
  const child = spawn(process.execPath, inline(program("probe.mjs")), { stdio: ["pipe", "pipe", "pipe"], env: {} });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end(JSON.stringify({ nonce: "n1", readyMs: 10_000, increment: 0, mark: null, outbound: null, ...job }));
  const code = await new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
  const line = stdout.split("\n").find((each) => each.startsWith("FORKLAB-PROBE n1 "));
  return { code, stderr, found: line === undefined ? undefined : JSON.parse(line.slice("FORKLAB-PROBE n1 ".length)) };
}

function serve(t: TestContext, port: number, cwd: string) {
  const child = spawn(process.execPath, inline(program("counter.mjs"), String(port)), { cwd, env: {}, stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  return child;
}

test("the counter starts at 0, counts, forgets everything with its process, and stores nothing", async (t) => {
  const directory = await temporary(t);
  const marker = join(directory, "deep/marker.txt");
  const port = await freePort(t);
  const service = serve(t, port, directory);

  const fresh = await probe({ port, marker });
  assert.equal(fresh.code, 0, fresh.stderr);
  assert.equal(fresh.found.service.counter, 0);
  assert.equal(fresh.found.service.pid, service.pid);
  assert.equal(fresh.found.marker, null);
  assert.deepEqual(readdirSync(directory), []);

  const counted = await probe({ port, marker, increment: 7, mark: "here\n" });
  assert.deepEqual(counted.found.increments, [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(counted.found.first, fresh.found.service);
  assert.deepEqual(counted.found.service, { ...fresh.found.service, counter: 7 });
  assert.equal(counted.found.marker, "here\n");
  assert.deepEqual(readdirSync(directory), ["deep"]);

  // What a cold boot looks like from outside: the marker stays, and neither the count nor the id does.
  const ended = new Promise((resolve) => service.on("close", resolve));
  service.kill("SIGKILL");
  await ended;
  serve(t, port, directory);
  const again = await probe({ port, marker });
  assert.equal(again.found.service.counter, 0);
  assert.notEqual(again.found.service.instance, fresh.found.service.instance);
  assert.equal(again.found.marker, "here\n");
});

test("the probe tells an open way out from a closed one", async (t) => {
  const directory = await temporary(t);
  const port = await freePort(t);
  serve(t, port, directory);
  const marker = join(directory, "marker.txt");
  const open = await probe({ port, marker, outbound: { host: "127.0.0.1", port: (await listening(t)).port } });
  assert.deepEqual(open.found.outbound, { connected: true, why: "connected" });
  const closed = await probe({ port, marker, outbound: { host: "127.0.0.1", port: await freePort(t) } });
  assert.deepEqual(closed.found.outbound, { connected: false, why: "ECONNREFUSED" });
  assert.equal(closed.found.pageCacheDropped, existsSync("/proc/sys/vm/drop_caches") && process.getuid?.() === 0);
});

test("the probe fails when no service comes up, and says nothing instead of guessing", async (t) => {
  const { code, found, stderr } = await probe({ port: await freePort(t), readyMs: 200, marker: "/nowhere/marker.txt" });
  assert.notEqual(code, 0);
  assert.equal(found, undefined);
  assert.match(stderr, /ECONNREFUSED/);
});
