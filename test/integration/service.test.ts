// Tenants, workers and what goes wrong between them, with real processes on this computer. The machines are MOCK, or the vendor's
// in-memory control plane where one has to lose an answer. Nothing is on a cluster.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmod, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { VirtaxLab } from "../../src/providers/virtax/virtax-lab.ts";
import { needOf } from "../../src/service/limits.ts";
import { MockPlatform, type LostJob, type Platform, type PlatformJob } from "../../src/service/platform.ts";
import { Worker } from "../../src/service/worker.ts";
import { USUAL_SIZE } from "../../src/providers/virtax/capacity.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";
import { ROOT, temporary } from "../support/index.ts";
import { secretOf, service } from "../support/service.ts";

const NEED = needOf(USUAL_SIZE, 1);
const ORDER = { fixture: "checkout" };
const SOON = { timeout: 60_000 };
const WORKER = join(ROOT, "test/support/service-worker.ts");

/** One in a process of its own, which is ended with the test. */
function worker(t: TestContext, path: string, what: "claim" | "work", leaseMs: number) {
  const child: ChildProcess = spawn(process.execPath, [WORKER, path, what, String(leaseMs)], { stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  child.stdout!.setEncoding("utf8").on("data", (text: string) => (said += text));
  child.stderr!.setEncoding("utf8").on("data", (text: string) => (said += /Warning|trace-warnings/.test(text) ? "" : text));
  const ended = new Promise<string>((resolve) => child.on("close", () => resolve(said)));
  t.after(() => (child.kill("SIGCONT"), child.kill("SIGKILL")));
  return { child, ended };
}
async function until(what: () => boolean, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; !what(); await sleep(20)) assert.ok(Date.now() < end, "it did not happen in time");
}
const childrenOf = (pid: number): number[] => {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).trim().split("\n").map(Number);
  } catch {
    return [];
  }
};
const isGoing = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // An orphaned zombie on Linux can still have a PID until init reaps it. It cannot execute or own a VM.
  // If process state cannot be read, conservatively count it as still going.
  try {
    return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z");
  } catch {
    try { return process.kill(pid, 0); } catch { return false; }
  }
};

describe("several workers", () => {
  test("take the last of the room once, however many come at the same moment", SOON, async (t) => {
    const { path, store, broker, ana, ben } = await service(t, { clock: false, one: { jobs: 4, machines: 100, cpus: 100, disks: 100, snapshots: 9, memoryBytes: 2 ** 40, storageBytes: 2 ** 45 }, all: { machines: 2 * NEED.machines } });
    for (let i = 0; i < 4; i++) broker.submit(ana, ORDER), broker.submit(ben, ORDER);
    const taken = (await Promise.all(Array.from({ length: 6 }, () => worker(t, path, "claim", 60_000).ended))).map((said) => JSON.parse(said) as string | null).filter((id) => id !== null);
    const { held, jobs } = store.overview();
    assert.deepEqual([taken.length, new Set(taken).size, jobs, held.machines], [2, 2, 2, 2 * NEED.machines]);
  });

  test("do the jobs of two tenants at once, each of which gets its own conclusions and is charged for its own time", SOON, async (t) => {
    const { path, store, broker, ana, ben } = await service(t, { clock: false });
    const [one, other] = [broker.submit(ana, ORDER), broker.submit(ben, { fixture: "inventory" })];
    await Promise.all([worker(t, path, "work", 5000).ended, worker(t, path, "work", 5000).ended]);
    assert.deepEqual([broker.get(ana, one.id).outcome, broker.get(ben, other.id).outcome], ["diagnosed", "diagnosed"]);
    assert.deepEqual([broker.result(ana, one.id)!.incident.id, broker.result(ben, other.id)!.incident.id], ["checkout", "inventory"]);
    for (const [token, id] of [[ana, one.id], [ben, other.id]] as const) {
      const { charged, credits } = broker.get(token, id);
      assert.ok(charged! > 0 && charged! < credits);
      assert.ok(broker.things(token, id).every(({ state }) => state === "gone"));
    }
    assert.deepEqual([store.overview().jobs, store.overview().held.machines], [0, 0]);
  });
});

describe("a worker that goes away in the middle of a job", () => {
  // Deliberately expire the killed/stopped worker, but allow a busy runner time to observe the live job first.
  const LEASE = 5000;
  async function underWay(t: TestContext) {
    const made = await service(t, { clock: false, all: { jobs: 1 } });
    const { id } = made.broker.submit(made.ana, ORDER);
    const waiting = made.broker.submit(made.ben, ORDER).id;
    const its = worker(t, made.path, "work", LEASE);
    await until(() => made.broker.things(made.ana, id).filter(({ state }) => state === "there").length >= 3);
    return { ...made, id, waiting, its };
  }

  test("killed: its room stays taken until its lease is over and its machines are shown to be gone, and only then somebody else's turn comes", { timeout: 120_000 }, async (t) => {
    const { store, broker, ana, ben, id, waiting, its } = await underWay(t);
    const machines = childrenOf(its.child.pid!);
    assert.ok(machines.length >= 2);
    its.child.kill("SIGKILL");
    await its.ended;
    // The recovering worker is not the expired worker: use the normal lease for its new, healthy job.
    const mine = new Worker({ store, platform: new MockPlatform() });
    assert.deepEqual([(await mine.recover()).length, await mine.next(), broker.usage(ana).held], [0, null, NEED]);
    await until(() => store.lost().length > 0);
    // Its lease is over, and that alone gives nothing back.
    assert.deepEqual([await mine.next(), broker.usage(ana).held], [null, NEED]);
    const [recovered] = await mine.recover();
    assert.deepEqual([recovered!.id, recovered!.state, recovered!.outcome, recovered!.charged], [id, "ended", "lost", recovered!.credits]);
    await until(() => !machines.some(isGoing));
    assert.equal(broker.usage(ana).held.machines, 0);
    assert.deepEqual([(await mine.next())!.id, broker.get(ben, waiting).outcome], [waiting, "diagnosed"]);
  });

  test("stopped for a while: nobody takes its machines for gone, and when it comes back it does no more than remove them", SOON, async (t) => {
    const { store, broker, ana, id, its } = await underWay(t);
    its.child.kill("SIGSTOP");
    await until(() => store.lost().length > 0);
    const mine = new Worker({ store, platform: new MockPlatform(), leaseMs: LEASE });
    const [looked] = await mine.recover();
    assert.deepEqual([looked!.state, looked!.outcome, /still going/.test(looked!.problem!), broker.usage(ana).held], ["unclean", "lost", true, NEED]);
    const asked = broker.things(ana, id).length;
    // Nobody tries again by themselves.
    assert.deepEqual([await mine.recover(), await mine.next()], [[], null]);
    its.child.kill("SIGCONT");
    await its.ended;
    const over = broker.get(ana, id);
    assert.deepEqual([over.state, over.outcome, over.charged, broker.usage(ana).held.machines, broker.things(ana, id).length], ["ended", "lost", over.credits, 0, asked]);
    assert.equal(broker.result(ana, id), null);
  });

  test("two that recover at once: one of them does it", SOON, async (t) => {
    const { store, id, its } = await underWay(t);
    its.child.kill("SIGKILL");
    await until(() => store.lost().length > 0);
    let looking = 0;
    const slow = Object.assign(new MockPlatform(), { recover: async () => (looking++, await sleep(300), { removed: [], left: [], settled: true }) });
    const [one, other] = [new Worker({ store, platform: slow, leaseMs: LEASE }), new Worker({ store, platform: slow, leaseMs: LEASE })];
    const done = (await Promise.all([one.recover(), other.recover()])).flat();
    assert.deepEqual([done.map((job) => job.id), looking], [[id], 1]);
  });
});

describe("a job that does not get to its end", () => {
  test("is ended when its time is up, and when its tenant or its operator says so, and leaves nothing", SOON, async (t) => {
    const { store, broker, ana, ben } = await service(t, { clock: false });
    // Exercise the 1s job deadline, not the expiry of a separate 300ms worker heartbeat lease.
    const mine = new Worker({ store, platform: new MockPlatform() });
    const late = broker.submit(ana, { ...ORDER, ms: 1000 });
    const [began, done] = [performance.now(), await mine.next()];
    assert.deepEqual([done!.id, done!.state, done!.outcome, broker.result(ana, late.id)!.outcome], [late.id, "ended", "expired", "inconclusive"]);
    assert.ok(performance.now() - began < 8000);
    for (const [stop, outcome, why] of [[(id: string) => broker.cancel(ana, id), "cancelled", /was cancelled/], [() => store.disable("ana"), "inconclusive", /shut out/]] as const) {
      const { id } = broker.submit(ana, ORDER);
      const going = mine.next();
      await until(() => broker.things(ana, id).length >= 3);
      stop(id);
      const { state, outcome: is, problem, charged, credits } = (await going)!;
      assert.deepEqual([state, is, why.test(problem!), charged! < credits], ["ended", outcome, true, true]);
    }
    assert.deepEqual([store.overview().jobs, store.overview().held.machines, childrenOf(process.pid).filter(isGoing).length], [0, 0, 0]);
    assert.equal(broker.usage(ben).held.machines, 0);
  });

  test("is refused by the worker when its fixture is another one by then, or the platform cannot run it, and nothing is made", SOON, async (t) => {
    const { store, broker, ana } = await service(t, { clock: false });
    const platform = Object.assign(new MockPlatform(), { open: () => assert.fail("a lab was opened") });
    const mine = new Worker({ store, platform });
    store.submit(ana, () => ({ fixture: "checkout", sha256: "0".repeat(64), parallel: 1, forks: 9, ms: 1000, amounts: NEED, credits: 1 }));
    assert.match((await mine.next())!.problem!, /the fixture was changed since the job was accepted/);
    const { id } = broker.submit(ana, { fixture: "orders" });
    const done = await mine.next();
    assert.deepEqual([done!.id, done!.state, done!.outcome, /mock cannot run orders: it needs/.test(done!.problem!), broker.things(ana, id)], [id, "ended", "failed", true, []]);
  });

  test("a machine that was asked for without an answer keeps the room of its job, also over a restart, until an operator knows better", SOON, async (t) => {
    const { store, broker, ana, path } = await service(t, { clock: false });
    const cluster = await faultyCluster(t, { exec: () => ({ output: "", code: 1 }) });
    const recovered: LostJob[] = [];
    const platform: Platform = {
      name: "the vendor's fake", real: false, cannot: () => null,
      open: ({ id, adapter, signal, deadline }: PlatformJob) => new VirtaxLab({ client: cluster.client, cluster: "vendor-fake", image: DEFAULT_IMAGE, runId: id, adapter, signal, until: deadline, callMs: 250, waitMs: 700, retryMs: 300, settleMs: 300 }),
      recover: async (job) => (recovered.push(job), { removed: [], left: [], settled: false }),
    };
    cluster.faults.set("Machine.Create", { how: "unheard" });
    const { id } = broker.submit(ana, ORDER);
    const mine = new Worker({ store, platform });
    const done = await mine.next();
    assert.deepEqual([done!.state, broker.usage(ana).held, broker.things(ana, id).map(({ name, state, id: is }) => [name, state, is])], ["unclean", NEED, [["source", "asked", null]]]);
    broker.recover(ana, id);
    const [again] = await mine.recover();
    assert.deepEqual([again!.state, /may still come/.test(again!.problem!), recovered[0]!.things.length], ["unclean", true, 1]);
    const { overview } = await import("../../src/service/store.ts").then(({ Store }) => ({ overview: new Store(path).overview() }));
    assert.deepEqual([overview.held, overview.unclean.map((job) => job.id)], [NEED, [id]]);
    store.resolve(id, "looked at the list of the cluster");
    assert.equal(broker.usage(ana).held.machines, 0);
  });
});

test("on the command line: an operator, two tenants, and tokens that are nowhere but in their files", { timeout: 90_000 }, async (t) => {
  const data = await temporary(t);
  const said: string[] = [];
  const cli = async (...args: string[]) => {
    const child = spawn(process.execPath, [join(ROOT, "src/cli.ts"), "service", ...args], { env: { PATH: process.env["PATH"], HOME: data, REWIND_DATA: data, VIRTAX_API: "10.9.8.7", VIRTAX_API_KEY: "canary-key-that-must-not-show" }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    for (const from of [child.stdout, child.stderr]) from.setEncoding("utf8").on("data", (text: string) => (output += text));
    const code = await new Promise((resolve) => child.on("close", resolve));
    said.push(output);
    return { code, output };
  };
  const ok = async (...args: string[]) => {
    const { code, output } = await cli(...args);
    assert.equal(code, 0, output);
    return output;
  };
  const file = (name: string) => join(data, `${name}.token`);
  for (const name of ["ana", "ben"]) {
    await ok("tenant", name, "--credits", "2000");
    await ok("token", name, "--out", file(name));
    assert.equal((await stat(file(name))).mode & 0o777, 0o600);
  }
  const tokens = await Promise.all(["ana", "ben"].map(async (name) => (await readFile(file(name), "utf8")).trim()));
  const job = /job_[0-9a-f-]+/.exec(await ok("submit", "--token", file("ana"), "--incident", "checkout", "--time", "60000"))![0];
  for (const verb of ["show", "cancel", "retry"]) assert.deepEqual(await cli(verb, job, "--token", file("ben")).then(({ code, output }) => [code, /there is no such job/.test(output)]), [2, true]);
  assert.match(await ok("jobs", "--token", file("ben")), /^0 jobs\./m);
  assert.match(await ok("work"), new RegExp(`${job}  checkout  ended  diagnosed`));
  const { job: shown, body } = JSON.parse((await ok("show", job, "--token", file("ana"), "--json")).split("\n").find((line) => line.startsWith("{"))!);
  assert.deepEqual([shown.id, body.outcome, body.provider.live], [job, "diagnosed", false]);
  assert.match(await ok("status"), /On a cluster it serves nobody/);

  await chmod(file("ana"), 0o644);
  await symlink(file("ben"), join(data, "link"));
  await writeFile(join(data, "wrong"), `${tokens[1]!.slice(0, -1)}\n`, { mode: 0o600 });
  for (const [args, why] of [
    [["jobs", "--token", file("ana")], /others can read the file with the token/],
    [["jobs", "--token", join(data, "link")], /cannot be read/],
    [["jobs", "--token", join(data, "wrong")], /this token is not valid/],
    [["jobs"], /say who you are/],
    [["token", "ben", "--out", file("ben")], /so it was revoked/],
    [["token", "ben"], /never shown/],
    [["submit", "--token", file("ben"), "--incident", "../x"], /only the incidents of this repository/],
    [["submit", "--token", file("ben"), "--incident", "checkout", "--credits", "5"], /--credits does nothing for service submit/],
    [["work", "--token", file("ben")], /--token does nothing for service work/],
    [["work", "--provider", "virtax"], /--provider belongs to/],
    [["resolve", job, "--not-made", "x"], /no such job that waits/],
    [["fly"], /service takes one of these/], [["show", "--token", file("ben")], /service takes one of these/], [["status", "x"], /service takes one of these/], [[], /service takes one of these/],
  ] as [string[], RegExp][]) {
    const { code, output } = await cli(...args);
    assert.deepEqual([code, why.test(output)], [2, true], output);
  }
  await ok("shut-out", "ben");
  assert.equal((await cli("jobs", "--token", file("ben"))).code, 2);
  const kept = await readFile(join(data, "service", "service.db"), "latin1");
  for (const secret of [...tokens.map(secretOf), "canary-key-that-must-not-show"]) assert.ok(![...said, kept].some((text) => text.includes(secret)));
});
