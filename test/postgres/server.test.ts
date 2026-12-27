// What the real PostgreSQL in the guest image says and does, asked past the agent wherever that is possible.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { stateOf } from "../../src/adapters/http-postgres/adapter.ts";
import { fingerprintOf, replay, type Branch, type Job } from "../../src/causal/lab.ts";
import { happens, patched, type Observation } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { containersFor, docker, withoutPostgres } from "../support/containers.ts";

const orders = incidentOf("orders");
const read = (seen: Observation) => stateOf(seen, { observe: { stock: "", orders: "", reservations: "" } });
const job = (events: Job["events"], patch: string | null = null): Omit<Job, "nonce"> => ({ seed: 1, events, patch, onInapplicable: "stop" });
const buys = (order: string, sku: string) => ["order.placed", { order, sku, quantity: 1 }] as const;
const continues = (order: string) => ["order.continues", { order }] as const;
const SOCKET = "/var/lib/rewind/socket";
/** PostgreSQL lets each user of the machine in as one role only. The agent's gets to the socket by the application's group. */
const USER_OF: Readonly<Record<string, string>> = { rewind_probe: "rewind:rewind-app", shop: "rewind-app", postgres: "postgres" };
const psql = ({ id }: Branch, role: string, ...sql: string[]) => docker("exec", "--user", USER_OF[role]!, id, "psql", "-XAtq", "-h", SOCKET, "-U", role, "-d", "shop", "-v", "ON_ERROR_STOP=1", ...sql.flatMap((each) => ["-c", each]));

describe("a real PostgreSQL", { concurrency: 4, skip: withoutPostgres }, () => {
  const started = async (t: TestContext, ...names: string[]) => {
    const lab = containersFor(t, orders.adapter!);
    return { lab, branches: await Promise.all(names.map((name) => lab.start(name, orders.app))) };
  };

  test("says itself that the order's transaction is open, on one of two connections, and that nothing of it is written", async (t) => {
    const { lab, branches: [branch] } = await started(t, "one");
    const { after } = await replay(lab, branch!, job(orders.warmUp), 60_000);
    assert.match(psql(branch!, "rewind_probe", "SELECT version()"), /^PostgreSQL 17\.\d+ on /);
    const asked = "SELECT application_name, state, xact_start IS NOT NULL, backend_xid IS NULL FROM pg_stat_activity WHERE usename = 'shop' ORDER BY 1";
    assert.equal(psql(branch!, "rewind_probe", asked), "shop-1|idle in transaction|t|t\nshop-2|idle|f|t");
    assert.equal(psql(branch!, "rewind_probe", "SELECT string_agg(id, ',') FROM orders"), "O-100");
    // What the agent reported of the two is what PostgreSQL answers to somebody else a moment later.
    const { continuity } = after;
    const own = psql(branch!, "rewind_probe", "SELECT pid, to_json(xact_start)#>>'{}' FROM pg_stat_activity WHERE application_name = 'shop-1'");
    assert.equal(own, `${continuity!["shop-1.backend"]}|${continuity!["shop-1.transaction-began"]}`);
    assert.notEqual(continuity!["shop-1.backend"], continuity!["shop-2.backend"]);
    assert.equal(continuity!["shop-2.transaction-began"], null);
  });

  test("lets the role that looks change nothing, also when it tries", async (t) => {
    const { branches: [branch] } = await started(t, "one");
    assert.throws(() => psql(branch!, "rewind_probe", "INSERT INTO orders VALUES ('O-1')"), /read-only transaction/);
    assert.throws(() => psql(branch!, "rewind_probe", "SET default_transaction_read_only = off", "INSERT INTO orders VALUES ('O-1')"), /permission denied for table orders/);
    assert.equal(psql(branch!, "rewind_probe", "SELECT rolname FROM pg_roles WHERE rolsuper ORDER BY 1"), "postgres");
  });

  test("runs where nothing gets in or out: no network but loopback, no port, and three rights that only its start needs", async (t) => {
    const { branches: [branch] } = await started(t, "one");
    const [host] = JSON.parse(docker("inspect", branch!.id)).map(({ HostConfig, NetworkSettings, Config }: any) => ({ network: HostConfig.NetworkMode, readOnly: HostConfig.ReadonlyRootfs, ports: NetworkSettings.Ports, user: Config.User, dropped: HostConfig.CapDrop, added: HostConfig.CapAdd.map((each: string) => each.replace("CAP_", "")).sort(), privileged: HostConfig.Privileged, binds: HostConfig.Binds }));
    assert.deepEqual(host, { network: "none", readOnly: true, ports: {}, user: "", dropped: ["ALL"], added: ["CHOWN", "SETGID", "SETUID"], privileged: false, binds: null });
    assert.equal(docker("exec", branch!.id, "ip", "route"), "");
    assert.match(docker("exec", branch!.id, "ip", "-4", "-o", "address"), /^\d+: lo +inet 127\.0\.0\.1\/8 [^\n]*$/);
    assert.equal(psql(branch!, "rewind_probe", "SHOW listen_addresses"), "");
  });

  test("makes the second order wait for a row the first has locked, which is a state a branch can rest in", async (t) => {
    const { lab, branches: [branch] } = await started(t, "one");
    const locking = patched(orders.app, orders.interventions.find(({ id }) => id === "lock-on-read")!);
    const { steps, after } = await replay(lab, branch!, job(happens([buys("O-1", "VASE"), buys("O-2", "VASE")]), locking), 60_000);
    assert.deepEqual(steps[1]!.notes, ["order O-2 waits for a lock in the database"]);
    assert.deepEqual(after.waiting, [{ key: "order:O-1:stock-read", task: "order O-1" }, { key: "database lock", task: "order O-2" }]);
    assert.deepEqual(read(after).sessions.map(({ name, blockedBy }) => [name, blockedBy]), [["shop-1", []], ["shop-2", ["shop-1"]]]);
    // It gets on by itself once the first is done, reads what is left by then, and stops at its own gate.
    const next = await replay(lab, branch!, job(happens([continues("O-1")])), 60_000);
    assert.deepEqual(read(next.after).gates, [{ gate: "order:O-2:stock-read", task: "order O-2", seen: { VASE: 1 } }]);
    assert.deepEqual(next.steps[0]!.notes, ['order O-1: 201 {"order":"O-1","status":"confirmed"}', 'order O-2 waits at order:O-2:stock-read, having read {"VASE":1}']);
  });

  test("refuses a stale write under REPEATABLE READ, with its own error code and no half of an order", async (t) => {
    const { lab, branches: [branch] } = await started(t, "one");
    const repeatable = patched(orders.app, orders.interventions.find(({ id }) => id === "repeatable-read")!);
    const { after } = await replay(lab, branch!, job(happens([buys("O-1", "VASE"), buys("O-2", "VASE"), continues("O-1"), continues("O-2")]), repeatable), 60_000);
    assert.deepEqual(read(after).answers.map(({ status, body }) => [status, body]), [[201, { order: "O-1", status: "confirmed" }], [500, { error: "internal", code: "40001" }]]);
    assert.deepEqual([read(after).tables["orders"], read(after).invariants], [[{ id: "O-1" }], []]);
  });

  test("keeps branches apart: what one commits, the others never see", async (t) => {
    const { lab, branches } = await started(t, "one", "two", "three");
    const [one, two, three] = branches as [Branch, Branch, Branch];
    await Promise.all(branches.map((branch) => replay(lab, branch, job(orders.warmUp), 60_000)));
    const before = await replay(lab, three, job([]), 60_000);
    await Promise.all([replay(lab, one, job(happens([["stock.delivered", { sku: "VASE", units: 5 }]])), 60_000), replay(lab, two, job(happens([continues("O-101")])), 60_000)]);
    const [first, second, third] = await Promise.all(branches.map(async (branch) => (await replay(lab, branch, job([]), 60_000)).after));
    const vases = (seen: Observation) => read(seen).tables["stock"]!.find(({ sku }) => sku === "VASE")!["available"];
    assert.deepEqual([first!, second!, third!].map(vases), [6, 0, 1]);
    assert.deepEqual([first!, second!, third!].map((seen) => read(seen).tables["orders"]!.length), [1, 2, 1]);
    assert.equal(fingerprintOf(third!), fingerprintOf(before.after));
    assert.deepEqual(third!.continuity, before.after.continuity);
    assert.equal(new Set([first!, second!, third!].map(({ continuity }) => continuity!["postgres.system"])).size, 3);
  });

  test("a connection that is lost is reported as what it is, and the machine never passes for the one before", async (t) => {
    const { lab, branches: [branch] } = await started(t, "one");
    await replay(lab, branch!, job(orders.warmUp), 60_000);
    // The held order's own connection, ended from outside. The shop does not survive that.
    psql(branch!, "shop", "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'shop-1'");
    await assert.rejects(replay(lab, branch!, job([]), 60_000), /ended with code 1: "the application ended with code 1: error: terminating connection due to administrator command"$/);
  });
});
