// The adapter for HTTP on PostgreSQL, as far as it goes without a PostgreSQL: its configuration, what it hands to a machine
// and what it accepts from one. The rest is in test/postgres.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { httpPostgres, stateOf } from "../../src/adapters/http-postgres/adapter.ts";
import { argumentsOf, parseConfig } from "../../src/adapters/http-postgres/config.ts";
import { UsageError } from "../../src/core/usage-error.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { patched, readTrace, tracePath, type Observation } from "../../src/incidents/incident.ts";
import { ContainerLab } from "../../src/providers/container/container-lab.ts";
import { ROOT, temporary } from "../support/index.ts";

const SHOP = join(ROOT, "fixtures/incidents/orders");
const written = () => JSON.parse(readFileSync(join(SHOP, "adapter.json"), "utf8"));
const { accessRules, attribute, fill, jobOf, markOf, restingSessions, strangersIn, telling, usersIn, variablesAsked } = await import(pathToFileURL(join(ROOT, "fixtures/http-postgres/agent.mjs")).href);

test("a configuration comes out as it was written, with the limits it left out", () => {
  const config = parseConfig(written());
  assert.deepEqual(config.database.sessions, ["shop-1", "shop-2"]);
  assert.deepEqual(config.limits, { bootMs: 40_000, settleMs: 10_000 });
  assert.match(config.invariants["no-oversell"]!, /^SELECT r\.sku AS subject.*\nFROM/);
});

describe("a configuration that cannot be used is refused, and the reason names the place", () => {
  const cases: [what: string, spoil: (config: any) => void, why: RegExp][] = [
    ["another schema", (c) => (c.schema = "rewind.http-postgres/2"), /its schema is not/],
    ["a word that means nothing", (c) => (c.databse = {}), /it has "databse", which means nothing here/],
    ["one deeper down", (c) => (c.app.shell = true), /app has "shell"/],
    ["no command", (c) => (c.app.command = []), /app\.command has to be a list of at least 1/],
    ["a shell line for a command", (c) => (c.app.command = "node server.mjs"), /app\.command has to be a list/],
    ["a file outside the directory", (c) => (c.app.files = ["../../../etc/passwd"]), /app\.files\[0\]/],
    ["an absolute file", (c) => (c.app.repairable = "/etc/passwd"), /app\.repairable/],
    ["the gate's own file", (c) => c.app.files.push("rewind-gate.mjs"), /rewind-gate\.mjs is there twice, or is a name this adapter uses itself/],
    ["a file twice", (c) => c.app.files.push("orders.mjs"), /orders\.mjs is there twice/],
    ["a file that keeps secrets", (c) => c.app.files.push("config/.env.production"), /app\.files\[\d\] is "config\/\.env\.production", a file that programs keep secrets in/],
    ["a password in a path", (c) => (c.app.health = "/health?token=canary-word"), /app\.health has to be a path that starts with \/, and is "\/health\?token=\[redacted\]"/],
    ["packages of its own", (c) => c.app.files.push("node_modules/pg/index.js"), /node_modules\/pg/],
    ["the port of the machine", (c) => (c.app.port = 8080), /app\.port cannot be 8080/],
    ["a port for root", (c) => (c.app.port = 80), /from 1024 to 65535/],
    ["another host for a path", (c) => (c.app.health = "http://example.com/"), /app\.health has to be a path/],
    ["the server's own role", (c) => (c.database.role = "postgres"), /database\.role cannot be postgres/],
    ["the role that looks", (c) => (c.database.role = "rewind_probe"), /database\.role cannot be rewind_probe/],
    ["a role with SQL in it", (c) => (c.database.role = 'x"; DROP'), /database\.role has to be a lower-case SQL name/],
    ["no session", (c) => (c.database.sessions = []), /database\.sessions has to be a list of at least 1/],
    ["two sessions of one name", (c) => (c.database.sessions = ["a", "a"]), /nobody could tell the two apart/],
    ["no actions", (c) => (c.actions = {}), /no actions/],
    ["an action that does both", (c) => (c.actions["order.placed"].release = "x"), /either opens a gate or sends a request/],
    ["an unknown method", (c) => (c.actions["order.placed"].request[0] = "BREW"), /request\[0\] has to be GET, POST/],
    ["a request without a name", (c) => delete c.actions["order.placed"].task, /order\.placed\.task has to be a text/],
    ["nothing to observe", (c) => (c.observe = {}), /observe has 0 queries/],
    ["no invariant", (c) => delete c.invariants, /invariants has to be an object/],
    ["a query that writes", (c) => (c.observe.stock = "DELETE FROM stock"), /observe\.stock has to be one query/],
    ["two queries in one", (c) => (c.observe.stock = "SELECT 1;"), /without a semicolon/],
    ["too many queries", (c) => (c.observe = Object.fromEntries(Array.from({ length: 41 }, (_, n) => [`q${n}`, "SELECT 1"]))), /41 queries, and 1 to 40/],
    ["a limit that is none", (c) => (c.limits = { settleMs: 0 }), /limits\.settleMs has to be a whole number from 100/],
  ];
  for (const [what, spoil, why] of cases) {
    test(what, () => {
      const config = written();
      spoil(config);
      assert.throws(() => parseConfig(config), (error: Error) => error instanceof UsageError && error.message.startsWith("this adapter configuration cannot be used: ") && why.test(error.message));
    });
  }
  for (const nothing of [null, [], "x", 1]) test(`${JSON.stringify(nothing)}`, () => assert.throws(() => parseConfig(nothing), /it has to be an object/));
});

/** The shop in a directory of the test's own, with something changed. */
async function altered(t: TestContext, file: string, change: (text: string) => string): Promise<string> {
  const directory = join(await temporary(t), "app");
  await cp(SHOP, directory, { recursive: true });
  await writeFile(join(directory, file), change(await readFile(join(directory, file), "utf8")));
  return directory;
}

describe("the adapter", () => {
  test("its digest covers everything but the repairable file, whose text is the application's own digest", async (t) => {
    const { adapter, app } = httpPostgres(SHOP);
    const digests = new Set([adapter.sha256]);
    for (const [file, from, to] of [["server.mjs", "sold out", "none left"], ["schema.sql", "('MUG', 12)", "('MUG', 13)"], ["adapter.json", '"port": 8081', '"port": 8082'], ["adapter.json", "HAVING", "HAVING true AND"]] as const) {
      digests.add(httpPostgres(await altered(t, file, (text) => { assert.ok(text.includes(from), from); return text.replace(from, to); })).adapter.sha256);
    }
    assert.equal(digests.size, 5);
    const other = httpPostgres(await altered(t, "orders.mjs", (text) => `${text}\n`));
    assert.deepEqual([other.adapter.sha256, other.app], [adapter.sha256, `${app}\n`]);
  });

  test("a machine's command holds the application as it is given, and no file but those named", () => {
    const { adapter } = httpPostgres(SHOP);
    const [node, , , , port, whole, ...more] = adapter.serve(8080, "// repaired");
    assert.deepEqual([node, port, more], ["node", "8080", []]);
    const { files, database } = JSON.parse(whole!);
    assert.deepEqual(Object.keys(files).sort(), ["orders.mjs", "rewind-gate.mjs", "server.mjs"]);
    assert.equal(files["orders.mjs"], "// repaired");
    assert.deepEqual(database.setup.map(({ file }: { file: string }) => file), ["schema.sql"]);
  });

  test("one that is too long for a command is refused, and says by how much", () => {
    assert.throws(() => httpPostgres(SHOP).adapter.serve(8080, "x".repeat(130 * 1024)), /are \d+ bytes, and at most 122880 fit/);
  });

  test("a file that is not there, and a configuration that is not JSON", async (t) => {
    assert.throws(() => httpPostgres(join(ROOT, "fixtures")), /cannot read .*adapter\.json/);
    const broken = await altered(t, "adapter.json", () => "{");
    assert.throws(() => httpPostgres(broken), /adapter\.json is not JSON/);
    const elsewhere = await altered(t, "adapter.json", (text) => text.replace("schema.sql", "missing.sql"));
    assert.throws(() => httpPostgres(elsewhere), /cannot read .*missing\.sql/);
  });

  test("an event is checked before any machine is made", () => {
    const { adapter } = httpPostgres(SHOP);
    const ask = (action: string, args = {}) => adapter.problemWith!({ id: "x", action, deps: [], args });
    assert.equal(ask("order.placed", { order: "O-1", sku: "MUG", quantity: 1 }), null);
    assert.equal(ask("order.placed", { order: "O-1", sku: "MUG" }), "order.placed needs the argument quantity");
    assert.match(ask("order.cancelled")!, /orders has no action order\.cancelled\. It has health\.checked,/);
    assert.match(ask("toString")!, /no action toString/);
    for (const event of readTrace(tracePath("orders")).events) assert.equal(adapter.problemWith!(event), null, event.id);
  });
});

describe("templates", () => {
  test("a whole placeholder keeps its type, and one inside a text becomes a text", () => {
    assert.deepEqual(fill({ a: "{n}", b: ["n is {n}", 3, null] }, { n: 2 }), { a: 2, b: ["n is 2", 3, null] });
    assert.deepEqual(argumentsOf({ a: "{n}", b: ["{m} {n}"], c: 1 }), ["n", "m", "n"]);
  });
  test("an argument cannot leave its place in a path, and a missing one is an error", () => {
    assert.equal(fill("/prices/{sku}", { sku: "../orders?x=1" }, (each: unknown) => encodeURIComponent(String(each))), "/prices/..%2Forders%3Fx%3D1");
    assert.throws(() => fill("{toString}", {}), /no argument toString/);
  });
});

describe("which blocked sessions stay blocked until an event comes", () => {
  const session = (pid: number, state: string, ...blockers: number[]) => ({ pid, state, blockers });
  for (const [what, sessions, resting] of [
    ["nobody waits", [session(1, "idle in transaction"), session(2, "idle")], []],
    ["one waits for a transaction that is held", [session(1, "idle in transaction"), session(2, "active", 1)], [2]],
    ["and another for that one", [session(3, "active", 2), session(1, "idle in transaction"), session(2, "active", 1)], [2, 3]],
    ["one waits for a transaction that is at work and will end", [session(1, "active"), session(2, "active", 1)], []],
    ["a deadlock, which PostgreSQL ends", [session(1, "active", 2), session(2, "active", 1)], []],
    ["one waits for a process that is none of the application's", [session(2, "active", 99)], []],
  ] satisfies [string, object[], number[]][]) {
    test(what, () => assert.deepEqual([...restingSessions(sessions)].sort(), resting));
  }
});

describe("which request waits in which session", () => {
  /** Session 1 holds a transaction at a gate. `asked` changes with each statement. */
  const session = (pid: number, state: string, asked: number, ...blockers: number[]) => ({ pid, name: `s-${pid}`, state, asked, changed: asked, blockers });
  const request = (number: number, at: number | null) => ({ number, task: "ABCDE"[number - 1], session: at });
  const at = (...sessions: ReturnType<typeof session>[]) => new Map(sessions.map((each) => [each.pid, markOf(each)]));
  const held = session(1, "idle in transaction", 0);
  const idle = (pid: number) => session(pid, "idle", 0);

  test("the only one that did anything waits in the only session that is new", () => {
    const { found } = attribute({ running: [request(2, null)], moved: new Set([2]), before: at(held, idle(2), idle(3)), sessions: [held, session(2, "active", 5, 1), idle(3)] });
    assert.deepEqual([...found], [[2, 2]]);
  });
  test("one that was left alone waits where it waited", () => {
    const waits = session(2, "active", 5, 1);
    const { found } = attribute({ running: [request(2, 2), request(3, null)], moved: new Set([3]), before: at(held, waits, idle(3)), sessions: [held, waits, session(3, "active", 6, 1)] });
    assert.deepEqual([...found], [[2, 2], [3, 3]]);
  });
  test("several that went on together have to be where they were", () => {
    const before = at(held, session(2, "active", 5, 4), session(3, "active", 6, 4), session(4, "idle in transaction", 1));
    const { found } = attribute({ running: [request(2, 2), request(3, 3)], moved: new Set([4]), before, sessions: [held, session(2, "active", 8, 1), session(3, "active", 9, 1), idle(4)] });
    assert.deepEqual([...found], [[2, 2], [3, 3]]);
  });

  // The audit's own case is the first one: 2 and 3 wait for 1, and 4 is at work. Two sessions, and two requests.
  for (const [what, sessions, running, moved, before, why] of [
    ["one is in two sessions and the other at work", [held, session(2, "active", 8, 1), session(3, "active", 8, 1), session(4, "active", 9)], [request(2, 2), request(3, 4)], [5], at(held, session(2, "active", 5, 5), idle(3), session(4, "active", 5, 5)), null],
    ["one is in two sessions and the other in none, which is work of its own", [held, session(2, "active", 8, 1), session(3, "active", 8, 1), idle(4)], [request(2, 2), request(3, 4)], [5], at(held, session(2, "active", 5, 5), idle(3), session(4, "active", 5, 5)), /2 requests \(B, C\) and as many sessions \(s-2, s-3\) wait, and which one waits where cannot be told/],
    ["one is between two statements of a transaction", [held, session(2, "active", 8, 1), session(3, "active", 8, 1), session(4, "idle in transaction", 9)], [request(2, 2), request(3, 4)], [5], at(held, session(2, "active", 5, 5), idle(3), session(4, "active", 5, 5)), /cannot be told/],
    ["nobody knows where one of several was", [held, session(2, "active", 8, 1), session(3, "active", 8, 1)], [request(2, 2), request(3, null)], [5], at(held, session(2, "active", 5, 5), idle(3)), /cannot be told/],
    ["there are more sessions than requests", [held, session(2, "active", 8, 1), session(3, "active", 8, 1)], [request(2, null)], [2], at(held, idle(2), idle(3)), /2 sessions wait for locks \(s-2, s-3\) and 1 request does \(B\)/],
    ["one waits in one session and has another transaction open", [held, session(2, "active", 8, 1), session(3, "idle in transaction", 8)], [request(2, null)], [2], at(held, idle(2), idle(3)), /B is in 2 sessions at once \(s-2, s-3\)/],
    ["one of them is still at work", [held, session(2, "active", 8, 1), idle(3)], [request(2, null), request(3, null)], [2, 3], at(held, idle(2), idle(3)), null],
  ] satisfies [string, object[], object[], number[], Map<number, string>, RegExp | null][]) {
    test(`is not known when ${what}`, () => {
      const told = attribute({ running, moved: new Set(moved), before, sessions });
      assert.equal(told.found, undefined);
      if (why === null) assert.equal(told.why, null);
      else assert.match(told.why, why);
    });
  }
});

test("of a program's last words, the line that names the error is kept, without what stands before it", () => {
  const pg = "/app/node_modules/pg/client.js:1\nerror: terminating connection\n    at x (y.js:1:1) {\n  code: '57P01',\n  routine: 'ProcessInterrupts'\n}\n\nNode.js v22.24.0\n";
  assert.equal(telling(pg), "error: terminating connection");
  assert.equal(telling("2026-01-01 10:00:00 UTC [7] FATAL:  no space\n2026-01-01 10:00:00 UTC [7] LOG:  shutting down\n"), "FATAL:  no space");
  assert.equal(telling("started\nlicence missing\n"), "licence missing");
  assert.equal(telling(" \n"), "it said nothing");
});

const orders = incidentOf("orders");
const shop = (changes: object = {}): Observation => ({
  waiting: [],
  state: { tables: { stock: [{ sku: "VASE", price: 1, available: 0 }], deliveries: [{ sku: "VASE", units: 2 }], orders: [], order_lines: [], reservations: [{ order_id: "O-1", sku: "VASE", quantity: 3 }] }, invariants: [{ invariant: "no-oversell", subject: "VASE", found: 3 }], sessions: [], gates: [], answers: [], ...changes },
});

describe("what a machine reports", () => {
  test("is judged from the rows as well as by SQL, and a disagreement is no finding", () => {
    assert.deepEqual(orders.judge(shop()), [{ invariant: "no-oversell", subject: "VASE", found: 3 }]);
    assert.throws(() => orders.judge(shop({ invariants: [] })), /disagree/);
    assert.throws(() => orders.judge(shop({ invariants: [{ invariant: "no-oversell", subject: "VASE", found: 4 }] })), /disagree/);
  });
  for (const [what, changes] of [["no tables", { tables: null }], ["a table missing", { tables: { stock: [] } }], ["an invariant without a number", { invariants: [{ invariant: "a", subject: "b", found: "3" }] }], ["no sessions", { sessions: undefined }], ["answers that are none", { answers: ["201"] }]] satisfies [string, object][]) {
    test(`is refused with ${what}`, () => assert.throws(() => stateOf(shop(changes), { observe: { stock: "SELECT 1", orders: "SELECT 1" } }), /does not have the expected shape/));
  }
});

test("every repair of the shop fits it, is a module, and leaves the planted bug in when it is meant to", async () => {
  for (const intervention of orders.interventions) {
    const source = patched(orders.app, intervention);
    assert.notEqual(source, orders.app);
    const module = await import(`data:text/javascript,${encodeURIComponent(source)}#${intervention.id}`);
    assert.deepEqual(Object.keys(module).sort(), ["begin", "readStock", "reserve"]);
  }
});

test("a container gets no network, three rights for its start, nothing to write to but memory, a limit on everything, and is never pulled", () => {
  const args = ContainerLab.runArguments("name", "run", "image", ["node", "-e", "code"]);
  const pairs = new Set(args.map((each, index) => `${each} ${args[index + 1]}`));
  for (const pair of ["--network none", "--cap-drop ALL", "--security-opt no-new-privileges", "--memory 768m", "--cpus 2", "--pids-limit 128", "--pull never", "--name name", "--label rewindlens-run=run"]) assert.ok(pairs.has(pair), pair);
  assert.ok(args.includes("--read-only") && args.includes("--rm"));
  // With `--init` the first process would stay root for as long as the container runs. Without it that is the agent.
  assert.deepEqual([args.filter((_, index) => args[index - 1] === "--cap-add"), args.includes("--init")], [["CHOWN", "SETGID", "SETUID"], false]);
  for (const never of ["--publish", "-p", "--privileged", "--volume", "-v", "--mount", "--env", "--env-file"]) assert.ok(!args.includes(never), never);
  assert.deepEqual(args.slice(-2), ["-e", "code"]);
});

describe("who may do what in a machine", () => {
  const PASSWD = "root:x:0:0:root:/root:/bin/sh\npostgres:x:70:70::/var/lib/postgresql:/bin/sh\nrewind:x:901:901::/var/empty:/sbin/nologin\nrewind-app:x:902:902::/var/empty:/sbin/nologin\n";
  test("three users are looked up, and without all three there is no way on", () => {
    assert.deepEqual(usersIn(PASSWD), { postgres: { uid: 70, gid: 70 }, agent: { uid: 901, gid: 901 }, app: { uid: 902, gid: 902 } });
    assert.throws(() => usersIn(PASSWD.replace("rewind-app", "somebody")), /no user rewind-app of its own/);
    assert.throws(() => usersIn(PASSWD.replace("902:902", "0:0")), /no user rewind-app of its own/);
    assert.throws(() => usersIn(PASSWD.replace("902:902", "901:901")), /one and the same/);
  });
  test("the database lets each user in as one role, and says nothing of anybody else", () => {
    assert.deepEqual(accessRules({ name: "all", role: "all" }), {
      // In quotes, or `all` would mean every database and every role.
      "pg_hba.conf": 'local all "postgres" peer map=rewind\nlocal "all" "all" peer map=rewind\nlocal "all" "rewind_probe" peer map=rewind\n',
      "pg_ident.conf": 'rewind "postgres" "postgres"\nrewind "rewind-app" "all"\nrewind "rewind" "rewind_probe"\n',
    });
  });
  test("of its own variables it says which are not as they should be, now or when it was started, by name and never by value", () => {
    const asked = variablesAsked(JSON.stringify({ nonce: "n", exact: { PATH: "/bin", HOSTNAME: "one" }, forms: { HOME: "^/(?:root)?$" } }));
    const say = (started: string, now = {}) => strangersIn(asked, started, now);
    assert.deepEqual(say("PATH=/bin\0HOSTNAME=one\0HOME=/root\0", { PATH: "/bin", HOSTNAME: "one", HOME: "/" }), { count: 0, some: [] });
    for (const [started, now, some] of [
      ["PATH=/bin:/canary\0", {}, [{ name: "PATH", known: true }]],
      ["PATH=/bin\0", { PATH: "/canary" }, [{ name: "PATH", known: true }]],
      ["HOME=/canary\0", {}, [{ name: "HOME", known: true }]],
      ["HOME=/root\n/canary\0", {}, [{ name: "HOME", known: true }]],
      ["REGION=canary\0", { REGION: "canary" }, [{ name: "REGION", known: false }]],
      ["", { REGION: "canary" }, [{ name: "REGION", known: false }]],
      ["path=/bin\0", {}, [{ name: "path", known: false }]],
      // Any of these could be a value: what is no name of a variable, and what has none.
      ["a canary=1\0", {}, [{ name: "", known: false }]], ["canary\0", {}, [{ name: "", known: false }]], ["=canary\0", {}, [{ name: "", known: false }]],
      ["toString=canary\0", {}, [{ name: "toString", known: false }]], ["__proto__=canary\0", {}, [{ name: "__proto__", known: false }]],
    ] as [string, object, object[]][]) assert.deepEqual(say(started, now), { count: some.length, some }, JSON.stringify(started));
    const many = say(Array.from({ length: 30 }, (_, index) => `V${index}=canary`).join("\0"));
    assert.deepEqual([many.count, many.some.length], [30, 20]);
  });
  test("a job comes out with what belongs to it, and nothing else", () => {
    const job = { nonce: "n-1", events: [{ id: "a", action: "b", args: { c: 1 } }], patch: null, onInapplicable: "stop" };
    assert.deepEqual(jobOf(JSON.stringify({ ...job, seed: 1, more: "x" })), job);
    assert.throws(() => jobOf(JSON.stringify({ ...job, events: Array(1001).fill(job.events[0]) })), /at most 1000 events/);
    assert.throws(() => jobOf(JSON.stringify({ ...job, events: [{ id: "a", action: "b" }] })), /its arguments/);
  });
});

test("a run, a branch and an image are named so that Docker takes none of them for an option", () => {
  const { adapter } = httpPostgres(SHOP);
  for (const [what, options] of [["image reference", { image: "--volume=/:/host" }], ["image reference", { image: "a b" }], ["run id", { runId: "--privileged" }], ["run id", { runId: "a.*" }]] as const) {
    assert.throws(() => new ContainerLab({ adapter, runId: "run", ...options }), (error: Error) => error instanceof UsageError && error.message.includes(`no usable ${what}`));
  }
  assert.ok(new ContainerLab({ adapter, runId: "20261227T000000Z-0123abcd", image: "ghcr.io/a/b@sha256:0123" }));
});
