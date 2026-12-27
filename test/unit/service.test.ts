// Several tenants on one store: who gets in, whose is what, what each may have, and what a worker that is gone leaves reserved.
// Nothing here is on a cluster, and no tenant's words reach a machine.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { diagnose } from "../../src/causal/diagnosis.ts";
import type { Job as Asked, Lab } from "../../src/causal/lab.ts";
import { LeaseLost } from "../../src/core/database.ts";
import { secretIn } from "../../src/core/secrets.ts";
import { USUAL_SIZE } from "../../src/providers/virtax/capacity.ts";
import type { Broker } from "../../src/service/broker.ts";
import { ALL_TENANTS, HELD, machineOf, needOf, ONE_TENANT, type Limits } from "../../src/service/limits.ts";
import { assertMayServe, MockPlatform, NOT_VOUCHED_FOR } from "../../src/service/platform.ts";
import { approvedFixture } from "../../src/service/shared-policy.ts";
import { NoSuchJob, NotAuthorized, Stopped, Store } from "../../src/service/store.ts";
import { TenantLab } from "../../src/service/tenant-lab.ts";
import { Worker } from "../../src/service/worker.ts";
import { ROOT } from "../support/index.ts";
import { inProcess } from "../support/page.ts";
import { HOUR, RICH, secretOf, service } from "../support/service.ts";

const NEED = needOf(USUAL_SIZE, 1);
const LEASE = 1000;
const errorOf = (work: () => unknown): Error => {
  try {
    work();
  } catch (error) {
    return error as Error;
  }
  return assert.fail("it did not throw");
};

describe("who gets in", () => {
  test("only whoever has the token, for as long as it is good, and all others hear the same", async (t) => {
    const { store, broker, ana, pass } = await service(t);
    const [id, secret] = [ana.slice(4, 20), secretOf(ana)];
    const other = store.issue("ana", HOUR);
    const ended = store.issue("ana", HOUR);
    assert.ok(store.revoke(ended.id));
    const wrong = [
      "", "x", id, secret, `rwl_${id}_`, `rwl_${id}_${"A".repeat(43)}`, `rwl_${"0".repeat(16)}_${secret}`, `${ana} `, ana.toUpperCase(), ana.slice(0, -1),
      `rwl_${other.id}_${secret}`, ended.token, "' OR 1=1 --", `rwl_${id}_${secret}\n`,
    ];
    for (const token of wrong) assert.deepEqual([errorOf(() => broker.list(token)).constructor, errorOf(() => broker.list(token)).message], [NotAuthorized, "this token is not valid"], token);
    assert.deepEqual(broker.list(other.token), []);
    pass(HOUR);
    assert.throws(() => broker.list(other.token), NotAuthorized);
    assert.deepEqual(broker.list(ana), []);
    store.disable("ana");
    assert.throws(() => broker.list(ana), NotAuthorized);
    assert.throws(() => store.issue("ana", 31 * 24 * HOUR), /30 days at most/);
  });

  test("a token is in no file, no answer and no error, and this program knows one when it sees it", async (t) => {
    const { path, broker, store, ana, ben } = await service(t);
    const secrets = [ana, ben].map(secretOf);
    const { id } = broker.submit(ana, { fixture: "checkout" });
    const answers = JSON.stringify([broker.list(ana), broker.get(ana, id), broker.things(ana, id), broker.usage(ana), broker.cancel(ana, id), store.overview()]);
    const errors = [() => broker.get(ben, id), () => broker.submit(ana, { fixture: ana }), () => broker.submit(ana, { fixture: "checkout", [ana]: 1 } as never), () => broker.list(`${ana}x`), () => broker.get(ana, ben)].map((each) => String(errorOf(each)));
    const kept = readdirSync(join(path, "..")).map((name) => readFileSync(join(path, "..", name), "latin1")).join("");
    for (const secret of secrets) for (const text of [answers, ...errors, kept]) assert.ok(!text.includes(secret));
    assert.match(secretIn(`it is ${ana}`)!, /a token of this program's service/);
  });
});

describe("whose is what", () => {
  const ASKS: Record<string, (broker: Broker, token: string, job: string) => unknown> = {
    get: (broker, token, job) => broker.get(token, job),
    result: (broker, token, job) => broker.result(token, job),
    things: (broker, token, job) => broker.things(token, job),
    cancel: (broker, token, job) => broker.cancel(token, job),
    recover: (broker, token, job) => broker.recover(token, job),
  };
  test("this is all that can be asked for of one job", async (t) => {
    const { broker } = await service(t);
    assert.deepEqual(Object.getOwnPropertyNames(Object.getPrototypeOf(broker)).sort(), ["constructor", "list", "submit", "usage", ...Object.keys(ASKS)].sort());
  });

  for (const [what, ask] of Object.entries(ASKS)) {
    test(`${what}: another tenant's job is answered like one that never was, and nothing of it changes`, async (t) => {
      const { store, broker, ana, ben } = await service(t);
      const waiting = broker.submit(ana, { fixture: "checkout" }).id;
      const { job: { id: running }, lease } = store.claim("worker", LEASE)!;
      assert.equal(running, waiting);
      const second = broker.submit(ana, { fixture: "checkout" }).id;
      store.asks(running, lease, "machine", "source", machineOf(USUAL_SIZE));
      const before = JSON.stringify([broker.list(ana), broker.things(ana, running)]);
      for (const job of [running, second, "job_00000000-0000-0000-0000-000000000000", "", "' OR 1=1 --"]) {
        const error = errorOf(() => ask(broker, ben, job));
        assert.deepEqual([error.constructor, error.message], [NoSuchJob, "there is no such job"], job);
      }
      assert.equal(JSON.stringify([broker.list(ana), broker.things(ana, running)]), before);
      assert.doesNotThrow(() => store.live(running, lease));
      assert.deepEqual([broker.list(ben), broker.usage(ben).jobs, broker.usage(ben).queued], [[], 0, 0]);
    });
  }

  test("nobody can say who they are in any other way than by the token, nor bring anything along", async (t) => {
    const { broker, ana, ben } = await service(t);
    for (const more of [{ tenant: "ben" }, { credits: 0 }, { image: "x" }, { app: "x" }, { trace: {} }, { limits: {} }]) assert.throws(() => broker.submit(ana, { fixture: "checkout", ...more } as never), /Nothing was accepted/);
    for (const fixture of ["../checkout", "", "nothing", "__proto__"]) assert.throws(() => broker.submit(ana, { fixture }), /only the incidents of this repository/);
    for (const wrong of [{ ms: 0 }, { ms: 1.5 }, { ms: Number.NaN }, { ms: ONE_TENANT.jobMs + 1 }, { ms: "9" }, { parallel: 0 }, { parallel: 9 }]) assert.throws(() => broker.submit(ana, { fixture: "checkout", ...wrong } as never), /takes a whole number/);
    const { id } = broker.submit(ana, { fixture: "checkout" });
    assert.deepEqual(Object.keys(broker.get(ana, id)).filter((name) => /tenant|worker|sha/.test(name)), []);
    assert.deepEqual(broker.list(ben), []);
  });

  test("the store itself keeps a job with its tenant, and its ledger as it was written", async (t) => {
    const { path, broker, ana } = await service(t);
    broker.submit(ana, { fixture: "checkout" });
    const db = new DatabaseSync(path);
    t.after(() => db.close());
    assert.throws(() => db.exec("UPDATE jobs SET tenant = (SELECT id FROM tenants WHERE name = 'ben')"), /a job stays with its tenant/);
    for (const sql of ["UPDATE ledger SET credits = 0", "DELETE FROM ledger"]) assert.throws(() => db.exec(sql), /only added to/);
  });
});

describe("what each may have", () => {
  const TIGHT: Partial<Limits> = { ...NEED, jobs: 1, forks: 462, jobMs: 300_000 };
  for (const which of ["one", "all"] as const) {
    test(`a job that takes just what ${which === "one" ? "a tenant" : "all tenants together"} may have is accepted, and with one less of anything it is not`, async (t) => {
      const exact = await service(t, { [which]: TIGHT });
      exact.broker.submit(exact.ana, { fixture: "checkout", ms: 300_000 });
      assert.notEqual(exact.store.claim("worker", LEASE), null);
      for (const name of [...HELD, "jobs", "forks"] as const) {
        const { store, broker, ana } = await service(t, { [which]: { ...TIGHT, [name]: TIGHT[name]! - 1 } });
        assert.throws(() => broker.submit(ana, { fixture: "checkout", ms: 300_000 }), new RegExp(`more than ${which === "one" ? "one tenant" : "all tenants"} may have at once: ${name}\\. Nothing was accepted`));
        assert.deepEqual([broker.list(ana), store.claim("worker", LEASE)], [[], null]);
      }
      const short = await service(t, { [which]: { ...TIGHT, jobMs: 299_999 } });
      assert.throws(() => short.broker.submit(short.ana, { fixture: "checkout", ms: 300_000 }), /Nothing was accepted/);
    });
  }

  test("room is taken in one step for the tenant and for all, and given back only when everything is gone", async (t) => {
    const { store, broker, ana, ben, usage } = await service(t, { all: { machines: NEED.machines }, one: { jobs: 2, machines: 100, cpus: 100, disks: 100, snapshots: 9, memoryBytes: 2 ** 40, storageBytes: 2 ** 45 } });
    const [first, second] = [broker.submit(ana, { fixture: "checkout" }), broker.submit(ben, { fixture: "checkout" })];
    const { job, lease } = store.claim("one", LEASE)!;
    assert.deepEqual([job.id, usage("ana").held, usage("ben").held.machines, store.claim("two", LEASE)], [first.id, NEED, 0, null]);
    store.asks(job.id, lease, "machine", "source", machineOf(USUAL_SIZE));
    // Whoever does the job says that it left nothing. The store knows of something, so it is not taken at its word.
    assert.equal(store.finish(job.id, lease, { outcome: "diagnosed", problem: null, result: null, clean: true }).state, "unclean");
    assert.deepEqual([usage("ana").held, store.claim("two", LEASE)], [NEED, null]);
    assert.throws(() => store.resolve(job.id, " "), /say how you know/);
    store.resolve(job.id, "looked");
    assert.equal(usage("ana").held.machines, 0);
    assert.equal(store.claim("two", LEASE)!.job.id, second.id);
  });

  test("a tenant has no more under way than it may, by the number of jobs and by each thing that they hold", async (t) => {
    const wide = { machines: 100, cpus: 100, disks: 100, snapshots: 9, memoryBytes: 2 ** 40, storageBytes: 2 ** 45 };
    for (const [what, most] of [["jobs", 2], ...HELD.map((what) => [what, 3 * NEED[what] - 1])] as [keyof Limits, number][]) {
      const { store, broker, ana } = await service(t, { one: { ...wide, jobs: 9, [what]: most }, all: { ...wide, jobs: 9 } });
      for (let i = 0; i < 3; i++) broker.submit(ana, { fixture: "checkout" });
      assert.deepEqual([1, 2, 3].map(() => store.claim("worker", LEASE) !== null), [true, true, false], what);
    }
  });

  test("a job that has to wait for room holds up nobody else, and whoever has less under way comes first", async (t) => {
    const { store, broker, tenant, ana, ben } = await service(t, { one: { jobs: 2, machines: 12, cpus: 12, disks: 20, snapshots: 2, memoryBytes: 2 ** 40, storageBytes: 2 ** 45 }, all: { machines: 9 } });
    const cem = tenant("cem");
    const order = { fixture: "checkout" };
    const [a1, , big, c1] = [broker.submit(ana, order), broker.submit(ana, order), broker.submit(ben, { ...order, parallel: 5 }), broker.submit(cem, order)];
    assert.deepEqual([store.claim("w", LEASE)!.job.id, store.claim("w", LEASE)!.job.id], [a1.id, c1.id]);
    assert.equal(broker.get(ben, big.id).state, "queued");
  });

  test("jobs that came at the same moment are done in the order in which they came", async (t) => {
    const { store, broker, ana, ben } = await service(t);
    const came = [ana, ben, ana, ben, ana, ben].map((token) => broker.submit(token, { fixture: "checkout" }).id);
    assert.deepEqual([...broker.list(ana), ...broker.list(ben)].map(({ id }) => id), [0, 2, 4, 1, 3, 5].map((index) => came[index]));
    const done = came.map(() => {
      const { job, lease } = store.claim("worker", LEASE)!;
      store.finish(job.id, lease, { outcome: "diagnosed", problem: null, result: null, clean: true });
      return job.id;
    });
    assert.deepEqual(done, came);
  });

  test("credits are set aside when a job is accepted, charged for the time it took, and never more than was set aside", async (t) => {
    const cost = NEED.cpus * 100_000;
    const { store, broker, ana, pass } = await service(t, { credits: 2 * cost });
    const order = { fixture: "checkout", ms: 100_000 };
    const [first, second] = [broker.submit(ana, order), broker.submit(ana, order)];
    assert.throws(() => broker.submit(ana, order), /not enough credits/);
    assert.equal(broker.usage(ana).credits, 0);
    broker.cancel(ana, second.id);
    assert.equal(broker.usage(ana).credits, cost);
    const { lease } = store.claim("worker", 10 ** 9)!;
    pass(1000);
    assert.equal(store.finish(first.id, lease, { outcome: "diagnosed", problem: null, result: null, clean: true }).charged, NEED.cpus * 1000);
    assert.equal(broker.usage(ana).credits, 2 * cost - NEED.cpus * 1000);
    const third = broker.submit(ana, order);
    const again = store.claim("worker", 10 ** 9)!;
    pass(500_000);
    assert.equal(store.finish(third.id, again.lease, { outcome: "expired", problem: null, result: null, clean: true }).charged, cost);
    store.grant("ana", 5);
    assert.equal(broker.usage(ana).credits, cost - NEED.cpus * 1000 + 5);
  });

  test("a queue has an end, for one and for all, and nobody waits in it for ever", async (t) => {
    const { store, broker, ana, ben, pass } = await service(t, { one: { queued: 2, queuedMs: 1000 }, all: { queued: 3 } });
    const order = { fixture: "checkout" };
    const first = broker.submit(ana, order);
    broker.submit(ana, order);
    assert.throws(() => broker.submit(ana, order), /as may wait for one tenant/);
    broker.submit(ben, order);
    assert.throws(() => broker.submit(ben, order), /as may wait for all tenants/);
    pass(1000);
    assert.equal(store.claim("worker", LEASE), null);
    assert.deepEqual([broker.get(ana, first.id).outcome, broker.get(ana, first.id).charged, broker.usage(ana).credits], ["expired", 0, RICH]);
    broker.submit(ana, order);
  });

  test("limits that are no numbers are no limits", async (t) => {
    const { store } = await service(t);
    for (const wrong of [Number.NaN, -1, 1.5, Infinity, "9", null]) {
      assert.throws(() => store.limitAll({ ...ALL_TENANTS, machines: wrong as never }), RangeError);
      assert.throws(() => store.addTenant("dan", { ...ONE_TENANT, cpus: wrong as never }, 0), RangeError);
    }
  });
});

describe("a worker that is gone", () => {
  const MACHINE = machineOf(USUAL_SIZE);
  async function claimed(t: Parameters<typeof service>[0]) {
    const made = await service(t);
    const { id } = made.broker.submit(made.ana, { fixture: "checkout" });
    const { lease } = made.store.claim("one", LEASE)!;
    return { ...made, id, lease };
  }

  test("leaves everything reserved, however long nothing is heard of it, until what it made is shown to be gone", async (t) => {
    const { path, store, broker, ana, id, lease, pass, now } = await claimed(t);
    store.asks(id, lease, "machine", "source", MACHINE);
    store.made(id, lease, "machine", "source", "m-1");
    store.asks(id, lease, "machine", "fork", MACHINE);
    assert.deepEqual([store.lost(), store.takeOver(id, "two", LEASE)], [[], null]);
    pass(LEASE);
    assert.deepEqual(store.lost().map((job) => job.id), [id]);
    pass(30 * 24 * HOUR - 24 * HOUR);
    // As after a restart: another process, with the same file.
    const later = new Store(path, now);
    t.after(() => later.close());
    const held = () => later.overview().held;
    assert.deepEqual([held(), later.claim("two", LEASE)], [NEED, null]);
    let taken = later.takeOver(id, "two", LEASE)!;
    assert.deepEqual(taken.things.map(({ name, id: is, state }) => [name, is, state]), [["source", "m-1", "there"], ["fork", null, "asked"]]);
    // Somebody else at the same time.
    assert.equal(store.takeOver(id, "three", LEASE), null);
    assert.equal(later.recovered(id, taken.lease, { removed: [], left: [{ id: "m-1", why: "it is held" }], settled: true }).state, "unclean");
    assert.deepEqual(held(), NEED);
    taken = later.takeOver(id, "two", LEASE)!;
    // Nothing is left, but one was asked for without an answer.
    assert.match(later.recovered(id, taken.lease, { removed: ["m-1"], left: [], settled: false }).problem!, /may still come/);
    assert.deepEqual(held(), NEED);
    taken = later.takeOver(id, "two", LEASE)!;
    const over = later.recovered(id, taken.lease, { removed: ["m-1"], left: [], settled: true });
    // How long it went on nobody knows.
    assert.deepEqual([over.state, over.outcome, over.charged === over.credits, held().machines], ["ended", "lost", true, 0]);
    assert.deepEqual(later.takeOver(id, "two", LEASE), null);
    assert.throws(() => broker.list(ana), NotAuthorized);
  });

  test("changes nothing any more when it comes back", async (t) => {
    const { store, id, lease, pass } = await claimed(t);
    store.asks(id, lease, "machine", "source", MACHINE);
    pass(LEASE);
    const late = {
      live: () => store.live(id, lease), beat: () => store.beat(id, lease, LEASE, 0), asks: () => store.asks(id, lease, "machine", "fork", MACHINE), made: () => store.made(id, lease, "machine", "source", "m-1"),
      owned: () => store.owned(id, lease, "machine", { id: "m-1", name: "source" }), gone: () => store.gone(id, lease),
      finish: () => store.finish(id, lease, { outcome: "diagnosed", problem: null, result: null, clean: true }), recovered: () => store.recovered(id, lease, { removed: [], left: [], settled: true }),
    };
    for (const [what, act] of Object.entries(late)) assert.throws(act, LeaseLost, what);
    const taken = store.takeOver(id, "two", LEASE)!;
    for (const [what, act] of Object.entries(late)) assert.throws(act, LeaseLost, what);
    assert.deepEqual(taken.things.map(({ state }) => state), ["asked"]);
  });

  test("a persisted cancellation wins over a worker result even before its next heartbeat; room is not released with a resource left", async (t) => {
    const { store, broker, ana, id, lease } = await claimed(t);
    store.asks(id, lease, "machine", "source", MACHINE);
    store.made(id, lease, "machine", "source", "m-1");
    broker.cancel(ana, id);
    const over = store.finish(id, lease, { outcome: "diagnosed", problem: null, result: JSON.stringify({ outcome: "diagnosed" }), clean: false });
    assert.deepEqual([over.state, over.outcome, over.problem, store.overview().held], ["unclean", "cancelled", "the job was cancelled", NEED]);
    assert.equal(broker.result(ana, id), null);
  });

  test("a tenant shut out before finish cannot publish a successful result even before the next heartbeat", async (t) => {
    const { store, id, lease } = await claimed(t);
    store.disable("ana");
    const over = store.finish(id, lease, { outcome: "diagnosed", problem: null, result: JSON.stringify({ outcome: "diagnosed" }), clean: true });
    assert.deepEqual([over.state, over.outcome, over.problem, store.overview().held.machines], ["ended", "inconclusive", "its tenant was shut out", 0]);
  });

  test("may go on for as long as it is heard of, and not past the end of its job", async (t) => {
    const { store, broker, ana, id, lease, pass } = await claimed(t);
    for (let i = 0; i < 5; i++) pass(LEASE - 1), store.beat(id, lease, LEASE, 5000);
    const { deadline } = store.live(id, lease);
    for (; deadline! > 0; ) {
      pass(LEASE - 1);
      const error = errorOf(() => (store.beat(id, lease, LEASE, 5000), assert.fail("still going")));
      if (error instanceof LeaseLost) break;
      assert.ok(error instanceof Stopped || error.message === "still going", String(error));
    }
    assert.deepEqual(store.lost().map((job) => job.id), [id]);
    assert.equal(broker.get(ana, id).state, "running");
  });

  for (const [what, stop, why] of [
    ["cancelled", ({ broker, ana, id }: any) => broker.cancel(ana, id), /was cancelled/],
    ["shut out", ({ store }: any) => store.disable("ana"), /shut out/],
    ["late", ({ pass, store, id, lease }: any) => { for (let i = 0; i < 400; i++) { pass(LEASE - 1); try { store.beat(id, lease, LEASE, 10 ** 9); } catch {} } }, /time of the job is up/],
  ] as const) {
    test(`hears that its job is ${what}, asks for nothing more, and can still say what is gone`, async (t) => {
      const its = await claimed(t);
      const { store, id, lease } = its;
      store.asks(id, lease, "machine", "source", MACHINE);
      store.made(id, lease, "machine", "source", "m-1");
      stop(its);
      for (const act of [() => store.beat(id, lease, LEASE, 10 ** 9), () => store.asks(id, lease, "machine", "fork", MACHINE), () => store.owned(id, lease, "machine", { id: "m-1", name: "source" })]) assert.throws(act, (error: Error) => error instanceof Stopped && why.test(error.message));
      store.gone(id, lease);
      assert.equal(store.finish(id, lease, { outcome: what, problem: null, result: null, clean: true }).state, "ended");
    });
  }
});

describe("what a job does", () => {
  /** A lab that says what was asked of it, and two jobs of two tenants on it. */
  async function two(t: Parameters<typeof service>[0]) {
    const made = await service(t);
    const [lab, asked]: [Lab, string[]] = [inProcess(), []];
    const watched: Lab = {
      info: lab.info, forks: lab.forks,
      start: (name, app) => (asked.push(`start ${name}`), lab.start(name, app)), capture: (branch, name) => (asked.push(`capture ${name}`), lab.capture(branch, name)),
      fork: (point, name) => (asked.push(`fork ${name}`), lab.fork(point, name)), send: (branch, ...rest) => (asked.push(`send ${branch.name}`), lab.send(branch, ...rest)),
      release: (name) => lab.release(name), cleanup: () => lab.cleanup(),
    };
    const fixture = approvedFixture("checkout");
    const jobOf = (token: string) => {
      const { id } = made.broker.submit(token, { fixture: "checkout" });
      const { lease } = made.store.claim(`worker of ${id}`, 60_000)!;
      return { id, lease, lab: new TenantLab({ lab: watched, store: made.store, job: id, lease, fixture }) };
    };
    return { ...made, asked, watched, fixture, a: jobOf(made.ana), b: jobOf(made.ben) };
  }
  const LOOK: Asked = { nonce: "n", seed: approvedFixture("checkout").trace.seed, events: [], patch: null, onInapplicable: "stop" };

  test("reaches its own machines and snapshots, and nobody else's, however exactly it names them", async (t) => {
    const { a, b, asked, fixture, broker, ben } = await two(t);
    const [mine, theirs] = [await a.lab.start("source-a", fixture.incident.app), await b.lab.start("source-b", fixture.incident.app)];
    const point = await a.lab.capture(mine, "point-a");
    asked.length = 0;
    for (const work of [
      () => b.lab.capture(mine, "stolen"), () => b.lab.fork(point, "stolen"), () => b.lab.send(mine, LOOK, 1000),
      // Its own name with another's id, and the other way round.
      () => b.lab.send({ ...mine, name: theirs.name }, LOOK, 1000), () => b.lab.send({ ...theirs, name: mine.name }, LOOK, 1000), () => b.lab.fork({ id: theirs.id, name: theirs.name }, "stolen"),
    ]) await assert.rejects(work(), /this job has no such (machine|snapshot)/);
    assert.deepEqual([asked, broker.things(ben, b.id).map(({ name }) => name)], [[], ["source-b"]]);
    assert.equal((await b.lab.send(theirs, LOOK, 1000)).code, 0);
    // A lease of one job is none for another.
    await assert.rejects(new TenantLab({ lab: inProcess(), store: (await service(t)).store, job: a.id, lease: a.lease, fixture }).start("x", fixture.incident.app), LeaseLost);
  });

  test("is what its fixture does, and nothing else goes into a machine", async (t) => {
    const { a, asked, fixture: { incident, trace } } = await two(t);
    await assert.rejects(a.lab.start("source-a", `${incident.app}\n`), /not the one of the job/);
    assert.deepEqual(asked, []);
    const source = await a.lab.start("source-a", incident.app);
    asked.length = 0;
    const event = trace.events[0]!;
    for (const odd of [{ patch: `${incident.app}\n` }, { seed: LOOK.seed + 1 }, { events: [{ ...event, id: "e99" }] }, { events: [event, { ...event, args: { x: 1 } } as never] }]) await assert.rejects(a.lab.send(source, { ...LOOK, ...odd }, 1000), /not among what the fixture of the job does/);
    assert.deepEqual(asked, []);
    await a.lab.send(source, { ...LOOK, events: incident.warmUp }, 1000);
  });

  test("holds no more at once than was reserved, and makes no more in all than it may", async (t) => {
    const { a, asked, fixture, broker, ana } = await two(t);
    const source = await a.lab.start("source-a", fixture.incident.app);
    const point = await a.lab.capture(source, "point-a");
    await a.lab.fork(point, "one-a");
    await a.lab.fork(point, "two-a");
    asked.length = 0;
    await assert.rejects(a.lab.fork(point, "three-a"), /more than was reserved for it: machines/);
    await assert.rejects(a.lab.capture(source, "again-a"), /more than was reserved for it: snapshots/);
    assert.deepEqual(asked, []);
    await a.lab.release("one-a");
    const { forks } = broker.get(ana, a.id);
    for (let made = 3; made < forks; made++) await a.lab.fork(point, `n-${made}`), await a.lab.release(`n-${made}`);
    await assert.rejects(a.lab.fork(point, "last"), new RegExp(`the job has made the ${forks} machines that it may`));
  });

  test("goes through all of this for a whole diagnosis, and never comes near a cluster", async (t) => {
    const { a, fixture: { incident, trace }, broker, store, ana, watched, fixture } = await two(t);
    const { body } = await diagnose({ lab: a.lab, incident, trace, emit: () => {}, concurrency: 1, maxRuns: 400, maxRehearsals: 60, maxMs: 60_000, execTimeoutMs: 20_000, exact: false });
    assert.deepEqual([body.outcome, body.cleanedUp], ["diagnosed", true]);
    const things = broker.things(ana, a.id);
    assert.ok(things.length > 40 && things.every(({ state }) => state === "gone"));
    for (const live of [true, undefined]) assert.throws(() => new TenantLab({ lab: { ...watched, info: { ...watched.info, live: live as never } }, store, job: a.id, lease: a.lease, fixture }), /no job of a tenant is run on a cluster/);
  });
});

describe("a cluster that tenants would share", () => {
  test("is refused, whatever it says of itself, and there is nothing that lets it through", async (t) => {
    const { store } = await service(t);
    const mock = new MockPlatform();
    for (const real of [true, undefined, null, "false", 0]) {
      const platform = Object.assign(Object.create(mock), { name: "a cluster", real, vouched: true, storage: "limited" });
      for (const act of [() => assertMayServe(platform), () => new Worker({ store, platform })]) assert.throws(act, /tenants cannot share a cluster\. Nothing here can show that it keeps them apart in: storage of each tenant, network bandwidth, disk operations per second, physical room, isolation from the host, a key for each tenant, erasing\. Nothing was made/);
    }
    assert.doesNotThrow(() => new Worker({ store, platform: mock }));
  });

  test("the installed SDK still says nothing of limits or tenants. When one does, this has to be looked at again", () => {
    const dist = join(ROOT, "node_modules/virtax/dist");
    const told = readdirSync(dist, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".d.ts")).map((name) => readFileSync(join(dist, name), "utf8")).join("\n");
    assert.ok(told.length > 10_000);
    assert.deepEqual(told.match(/iops|bandwidth|quota|tenant|crypto-?shred|erase/gi) ?? [], []);
    assert.equal(Object.keys(NOT_VOUCHED_FOR).length, 7);
  });
});
