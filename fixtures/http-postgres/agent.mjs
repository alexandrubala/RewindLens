// Runs inside a machine as its own command. It starts a real PostgreSQL server and one HTTP application, and then takes
// jobs: requests to send to that application, and gates to open. It holds every request that has no answer yet, so the
// requests under way are part of what a capture of the machine captures.
//
// It judges nothing. It reads the database with `psql`, as a role of its own that can write nothing, and reports what it
// found. The application's own driver, connections and code have no part in that.
//
// What makes a replay repeatable is that one event at a time is sent and played out before the next. "Played out" means
// that every request under way was answered, or waits at a gate, or waits in PostgreSQL for a lock that a transaction
// waiting at a gate holds. Anything else, such as an application that hangs, ends in an error and never in a finding.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const HOME = "/var/lib/postgresql/rewind";
/** The one directory with the socket. Nobody but this user can enter it, and PostgreSQL listens nowhere else. */
const SOCKET = join(HOME, "socket");
const PROBE = "rewind_probe";
/** Where the image keeps the packages that applications may import. */
const PACKAGES = "/opt/rewind/node_modules";
const MOST_ANSWER_BYTES = 256 * 1024;

/** The event cannot happen now, and nothing was changed by finding that out. */
class Inapplicable extends Error {}

/** Puts an event's arguments into a template. A text that is nothing but one `{name}` becomes the argument itself, a number too. */
export function fill(template, args, write = String) {
  const argument = (name) => {
    if (!Object.hasOwn(args, name)) throw new Error(`the event has no argument ${name}`);
    return args[name];
  };
  if (typeof template === "string") {
    const whole = /^\{(\w+)\}$/.exec(template);
    return whole !== null && write === String ? argument(whole[1]) : template.replace(/\{(\w+)\}/g, (_, name) => write(argument(name)));
  }
  if (Array.isArray(template)) return template.map((each) => fill(each, args));
  if (typeof template === "object" && template !== null) return Object.fromEntries(Object.entries(template).map(([key, each]) => [key, fill(each, args)]));
  return template;
}

/**
 * Which of the blocked sessions stay blocked until an event comes: those that wait, directly or through others, for a
 * transaction that is idle at a gate. Sessions that only wait for each other are a deadlock, which PostgreSQL ends soon.
 */
export function restingSessions(sessions) {
  const byPid = new Map(sessions.map((session) => [session.pid, session]));
  const resting = new Set();
  for (let grew = true; grew; ) {
    grew = false;
    for (const { pid, blockers } of sessions) {
      if (blockers.length === 0 || resting.has(pid)) continue;
      const held = blockers.some((blocker) => resting.has(blocker) || (byPid.get(blocker)?.blockers.length === 0 && byPid.get(blocker).state === "idle in transaction"));
      if (held) {
        resting.add(pid);
        grew = true;
      }
    }
  }
  return resting;
}

const messageOf = (error) => String(error?.message ?? error);
/** The one line of a program's last words that says most: the last that names an error, or else the very last. */
export function telling(text) {
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const named = lines.flatMap((line) => /(?:\b\w*(?:error|exception)|\bfatal|\bpanic): .+/i.exec(line) ?? []);
  return (named.at(-1) ?? lines.at(-1) ?? "it said nothing").slice(0, 400);
}
const quoted = (text) => `'${text.replaceAll("'", "''")}'`;
/** Order means nothing in a table, so rows are put in one that is always the same. */
const inOrder = (rows) => rows.map((row) => [JSON.stringify(row), row]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, row]) => row);

/** A program that runs on in the background, with the end of what it said. */
function background(name, command, options) {
  const [program, ...args] = command;
  const child = spawn(program, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  const running = { name, pid: child.pid, said: "", ended: null, onEnd: () => {} };
  const hear = (chunk) => (running.said = (running.said + chunk).slice(-8000));
  child.stdout.setEncoding("utf8").on("data", hear);
  child.stderr.setEncoding("utf8").on("data", hear);
  const end = (how) => {
    running.ended ??= `${name} ${how}: ${telling(running.said)}`;
    running.onEnd();
  };
  child.on("error", (error) => end(`could not be started (${error.message})`));
  child.on("close", (code, signal) => end(`ended with ${signal ?? `code ${code}`}`));
  return running;
}

/** Runs a command to its end. Rejects with what it said when it fails or takes too long. */
async function toEnd(command, { input = "", env, timeoutMs }) {
  const [program, ...args] = command;
  const child = spawn(program, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let errors = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (errors += chunk));
  child.stdin.on("error", () => {});
  child.stdin.end(input);
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const code = await new Promise((resolve, reject) => child.on("error", reject).on("close", resolve));
  clearTimeout(timer);
  if (code !== 0) throw new Error(`${program} ended with ${code === null ? `a signal, after at most ${timeoutMs} ms` : `code ${code}`}: ${telling(errors)}`);
  return out;
}

/** The kernel's own word for when a process started. Another process with the same number has another one. */
const startOf = (pid) => Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1).split(" ")[19]);

/** Starts the server, the application and everything between them. Rejects with the reason when any of it fails. */
async function boot(bundle) {
  const { app, database, limits, files } = bundle;
  const env = { PATH: process.env.PATH, TZ: "UTC", LANG: "C.UTF-8", HOME };
  const deadline = performance.now() + limits.bootMs;
  const left = () => Math.max(1, Math.ceil(deadline - performance.now()));
  const data = join(HOME, "data");
  const root = join(HOME, "app");
  if (existsSync(data)) throw new Error("this machine was used before, and an incident starts on a new one");
  mkdirSync(SOCKET, { recursive: true, mode: 0o700 });

  // Not synced once it is made, which matters only to a machine that crashes in its first second. Commits are, as always.
  await toEnd(["initdb", "--pgdata", data, "--username", "postgres", "--auth", "trust", "--encoding", "UTF8", "--locale", "C", "--no-sync", "--no-instructions"], { env, timeoutMs: left() });
  const settings = {
    listen_addresses: "", unix_socket_directories: SOCKET, unix_socket_permissions: "0700", timezone: "UTC", log_timezone: "UTC",
    // Nothing may happen in the database that no event asked for.
    autovacuum: "off", jit: "off",
    // A guest's kernel need not have /dev/shm.
    dynamic_shared_memory_type: "mmap", shared_buffers: "32MB", max_connections: "24",
  };
  const postgres = background("PostgreSQL", ["postgres", "-D", data, ...Object.entries(settings).flatMap(([name, value]) => ["-c", `${name}=${value}`])], { env });

  /** Every connection made here is a process and a connection of its own, and leaves nothing behind. */
  const psql = (role, name, sql, ...flags) =>
    toEnd(["psql", "--no-psqlrc", "--quiet", "--no-align", "--tuples-only", "--set", "ON_ERROR_STOP=1", ...flags, "--host", SOCKET, "--username", role, "--dbname", name], { env: { ...env, PGAPPNAME: PROBE }, input: sql, timeoutMs: limits.settleMs });

  for (;;) {
    if (postgres.ended !== null) throw new Error(postgres.ended);
    try {
      await psql("postgres", "postgres", "SELECT 1;");
      break;
    } catch (error) {
      if (left() <= 1) throw new Error(`PostgreSQL did not answer in time: ${messageOf(error)}`);
      await sleep(50);
    }
  }
  await psql("postgres", "postgres", `CREATE ROLE "${database.role}" LOGIN;\nCREATE ROLE ${PROBE} LOGIN IN ROLE pg_monitor, pg_read_all_data;\nALTER ROLE ${PROBE} SET default_transaction_read_only = on;\nCREATE DATABASE "${database.name}" OWNER "${database.role}";`);
  await psql("postgres", database.name, `ALTER SCHEMA public OWNER TO "${database.role}";\nGRANT EXECUTE ON FUNCTION pg_control_system() TO ${PROBE};`);
  for (const { file, sql } of database.setup) {
    await psql(database.role, database.name, sql, "--single-transaction").catch((error) => {
      throw new Error(`${file} failed: ${messageOf(error)}`);
    });
  }

  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  if (existsSync(PACKAGES)) symlinkSync(PACKAGES, join(root, "node_modules"));
  return { bundle, env, root, postgres, psql, left };
}

/** `identity` is drawn when the process starts. A machine that started again, and did not carry on, has another one. */
export async function createAgent(bundle, identity = { instance: randomUUID(), pid: process.pid }) {
  const { app, database, actions, observe, invariants, limits } = bundle;
  const { env, root, postgres, psql, left } = await boot(bundle);

  /** Every request that was ever sent, in order. */
  const operations = [];
  let changes = 0;
  let wake = () => {};
  const changed = () => {
    changes++;
    wake();
  };

  // The gates. An operation that asks at one gets no answer until an event opens it.
  const gates = createServer((asked, answer) => {
    let text = "";
    asked.setEncoding("utf8");
    asked.on("data", (chunk) => (text += chunk));
    asked.on("end", () => {
      const refuse = (why) => answer.writeHead(409, { "content-type": "text/plain" }).end(why);
      const operation = operations[Number(asked.headers["rewind-operation"] || NaN) - 1];
      let said;
      try {
        said = JSON.parse(text);
      } catch {
        return refuse("a gate is asked for in JSON");
      }
      if (typeof said?.gate !== "string") return refuse("a gate needs a name");
      if (operation === undefined || operation.answer !== null || operation.gate !== null) return refuse("a gate needs the operation it belongs to, once at a time");
      const gate = { name: said.gate, seen: said.seen ?? null, open: () => answer.writeHead(200).end() };
      operation.gate = gate;
      answer.on("close", () => {
        // Also when the application gave up waiting. Then the operation runs again, and has to come to rest once more.
        if (operation.gate === gate) operation.gate = null;
        changed();
      });
      changed();
    });
  });
  await new Promise((resolve, reject) => gates.on("error", reject).listen(0, "127.0.0.1", resolve));

  const service = background("the application", app.command, {
    cwd: root,
    env: { ...env, PORT: String(app.port), PGHOST: SOCKET, PGUSER: database.role, PGDATABASE: database.name, REWIND_GATE: `http://127.0.0.1:${gates.address().port}/` },
  });
  postgres.onEnd = service.onEnd = changed;
  const ended = () => postgres.ended ?? service.ended;
  /** What ended, if something has. Asked when a connection broke or a process is missing, which shows a moment before its end does. */
  const endedByNow = async () => {
    for (const until = performance.now() + 1000; ended() === null && performance.now() < until; ) await sleep(10);
    return ended();
  };

  /** Sends a request to the application, and resolves with its answer however long that takes. */
  const call = (method, path, body, headers = {}) =>
    new Promise((resolve, reject) => {
      const text = body === undefined ? "" : JSON.stringify(body);
      const sent = request({ host: "127.0.0.1", port: app.port, method, path, agent: false, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers } }, (response) => {
        let answer = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          answer += chunk;
          if (answer.length > MOST_ANSWER_BYTES) sent.destroy(new Error(`its answer is longer than ${MOST_ANSWER_BYTES} bytes`));
        });
        response.on("error", reject);
        response.on("end", () => {
          let read = answer;
          try {
            read = JSON.parse(answer);
          } catch {}
          resolve({ status: response.statusCode, body: read });
        });
      });
      sent.on("error", reject);
      sent.end(text);
    });

  const sessionsNow = async () =>
    JSON.parse(await psql(PROBE, database.name, `SELECT coalesce(json_agg(json_build_object('pid', pid, 'name', application_name, 'state', state, 'blockers', to_json(pg_blocking_pids(pid)))), '[]') FROM pg_stat_activity WHERE usename = ${quoted(database.role)};`));

  for (let why = "it did not listen"; ; await sleep(25)) {
    if (ended() !== null) throw new Error(ended());
    if (left() <= 1) throw new Error(`the application was not ready in time: ${why}. ${telling(service.said)}`);
    try {
      const { status } = await call("GET", app.health);
      if (status !== 200) throw new Error(`${app.health} answers ${status}`);
      const names = (await sessionsNow()).map(({ name }) => name).sort();
      if (JSON.stringify(names) === JSON.stringify([...database.sessions].sort())) break;
      why = `its database sessions are ${names.join(", ") || "none"}, and not ${database.sessions.join(", ")}`;
    } catch (error) {
      why = messageOf(error);
    }
  }

  const TABLES = Object.entries(observe).map(([name, sql]) => `${quoted(name)}, (SELECT coalesce(json_agg(r), '[]') FROM (\n${sql}\n) r)`);
  const INVARIANTS = Object.entries(invariants).map(([name, sql]) => `${quoted(name)}, (SELECT coalesce(json_agg(r), '[]') FROM (\n${sql}\n) r)`);
  // One statement in one snapshot, so tables, invariants and sessions are of the same moment.
  const LOOK = `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT json_build_object(
  'tables', json_build_object(${TABLES.join(", ")}),
  'invariants', json_build_object(${INVARIANTS.join(", ")}),
  'server', (SELECT json_build_object('started', pg_postmaster_start_time(), 'system', system_identifier::text) FROM pg_control_system()),
  'sessions', (SELECT coalesce(json_agg(json_build_object(
      'name', application_name, 'state', state, 'statement', query, 'pid', pid, 'connected', backend_start, 'transaction', xact_start, 'asked', query_start, 'xid', backend_xid::text,
      'virtual', (SELECT virtualtransaction FROM pg_locks l WHERE l.pid = a.pid AND l.locktype = 'virtualxid' LIMIT 1),
      'blockedBy', (SELECT coalesce(json_agg(b.application_name ORDER BY b.application_name), '[]') FROM pg_stat_activity b WHERE b.pid = ANY (pg_blocking_pids(a.pid)))
    ) ORDER BY application_name, pid), '[]') FROM pg_stat_activity a WHERE usename = ${quoted(database.role)}));
COMMIT;`;

  /** What the database holds, by its own word, and who waits for what. Changes nothing. */
  async function look() {
    if (ended() !== null) throw new Error(ended());
    const { tables, invariants: rows, server, sessions } = JSON.parse(await psql(PROBE, database.name, LOOK));
    const broken = Object.entries(rows).flatMap(([invariant, found]) =>
      inOrder(found).map((row) => {
        if (typeof row.subject !== "string" || !Number.isSafeInteger(row.found) || row.found < 0) throw new Error(`the invariant ${invariant} has to give a text "subject" and a whole number "found", and gave ${JSON.stringify(row)}`);
        return { invariant, subject: row.subject, found: row.found };
      }),
    );
    const names = sessions.map(({ name }) => name).sort();
    if (JSON.stringify(names) !== JSON.stringify([...database.sessions].sort())) throw new Error((await endedByNow()) ?? `the application's database sessions are ${names.join(", ") || "none"} by now, and not ${database.sessions.join(", ")}`);
    let started;
    try {
      started = startOf(service.pid);
    } catch (error) {
      throw new Error((await endedByNow()) ?? messageOf(error));
    }
    const open = operations.filter(({ answer }) => answer === null);
    const continuity = {
      "application.process": service.pid, "application.started": started,
      "postgres.process": postgres.pid, "postgres.started": server.started, "postgres.system": server.system,
    };
    for (const { name, pid, connected, transaction, asked, xid, virtual } of sessions) {
      Object.assign(continuity, {
        [`${name}.backend`]: pid, [`${name}.connected`]: connected, [`${name}.transaction-began`]: transaction, [`${name}.transaction`]: virtual, [`${name}.transaction-id`]: xid, [`${name}.last-statement-began`]: asked,
      });
    }
    return {
      state: {
        tables: Object.fromEntries(Object.entries(tables).map(([name, found]) => [name, inOrder(found)])),
        invariants: broken,
        sessions: sessions.map(({ name, state, statement, blockedBy }) => ({ name, state, statement, blockedBy })),
        gates: open.flatMap(({ task, gate }) => (gate === null ? [] : [{ gate: gate.name, task, seen: gate.seen }])),
        answers: operations.flatMap(({ task, answer }) => (answer === null ? [] : [{ task, ...answer }])),
      },
      waiting: open.map(({ task, gate }) => ({ key: gate?.name ?? "database lock", task })),
      continuity,
    };
  }

  /** Waits until nothing goes on any more without an event. Rejects when that does not happen in time. */
  async function playOut() {
    const deadline = performance.now() + limits.settleMs;
    for (;;) {
      if (ended() !== null) return;
      const running = operations.filter(({ answer, gate }) => answer === null && gate === null);
      if (running.length === 0) return;
      if (performance.now() > deadline) {
        throw new Error(`the application did not come to rest within ${limits.settleMs} ms: ${running.map(({ task }) => task).join(", ")} got no answer, and waits neither at a gate nor for a lock that will be held`);
      }
      const seen = changes;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 20);
        wake = () => (clearTimeout(timer), resolve());
        if (changes !== seen) wake();
      });
      wake = () => {};
      if (changes !== seen) continue;
      // All of them may be waiting in PostgreSQL. Its answer counts only when nothing has happened since it was asked.
      const resting = restingSessions(await sessionsNow());
      if (changes === seen && resting.size === running.length) return;
    }
  }

  function begin(action, args) {
    const task = String(fill(action.task, args));
    const operation = { number: operations.length + 1, task, gate: null, answer: null };
    operations.push(operation);
    const [method, path] = action.request;
    call(method, fill(path, args, (each) => encodeURIComponent(String(each))), action.body === undefined ? undefined : fill(action.body, args), { "rewind-operation": String(operation.number) }).then(
      (answer) => (operation.answer = answer),
      // The request is over, and nobody knows what came of it.
      (error) => (operation.answer = { status: 0, body: `the connection broke: ${messageOf(error)}` }),
    ).then(changed);
  }

  /** Opens the gate to the one whose request came first. Two at once would make their order a matter of luck. */
  function release(action, args) {
    const name = String(fill(action.release, args));
    const held = operations.find(({ gate }) => gate?.name === name);
    if (held === undefined) throw new Inapplicable(`nothing was waiting at ${name}`);
    const { gate } = held;
    held.gate = null;
    gate.open();
    return [held.task];
  }

  /** What became of each operation since `before`, in the order they were sent. */
  const notesSince = (before) =>
    operations.flatMap(({ task, gate, answer }, index) => {
      const then = before[index];
      if (answer !== null) return then?.answer === answer ? [] : [`${task}: ${answer.status} ${JSON.stringify(answer.body)}`.slice(0, 600)];
      if (gate !== null) return then?.gate === gate ? [] : [`${task} waits at ${gate.name}${gate.seen === null ? "" : `, having read ${JSON.stringify(gate.seen)}`}`.slice(0, 600)];
      return then !== undefined && then.gate === null ? [] : [`${task} waits for a lock in the database`];
    });

  async function repair(text) {
    writeFileSync(join(root, app.repairable), text);
    const { status, body } = await call("POST", app.reload);
    if (status !== 200) throw new Error(`the application did not take the repair: ${status} ${JSON.stringify(body).slice(0, 300)}`);
  }

  async function run({ nonce, events, patch, onInapplicable }) {
    const before = await look();
    // Nobody can look into it any more, so there is no state after it.
    const crashed = (steps) => ({ nonce, ...identity, before, steps, crash: ended(), after: before });
    const steps = [];
    if (patch !== null) await repair(patch);
    for (const { id, action: name, args } of events) {
      const step = { id, action: name, applied: true, why: null, resumed: [], notes: [] };
      steps.push(step);
      const then = operations.map(({ gate, answer }) => ({ gate, answer }));
      try {
        if (!Object.hasOwn(actions, name)) throw new Inapplicable(`the application knows no action ${name}`);
        const action = actions[name];
        if (action.release === undefined) begin(action, args);
        else step.resumed = release(action, args);
        await playOut();
        step.notes = notesSince(then);
      } catch (error) {
        if (!(error instanceof Inapplicable)) throw new Error(`${id}: ${messageOf(error)}`);
        Object.assign(step, { applied: false, why: error.message });
        if (onInapplicable === "stop") break;
      }
      if (operations.some(({ answer }, index) => answer?.status === 0 && !then[index]?.answer)) await endedByNow();
      if (ended() !== null) return crashed(steps);
    }
    try {
      return { nonce, ...identity, before, steps, crash: null, after: await look() };
    } catch (error) {
      if (ended() !== null) return crashed(steps);
      throw error;
    }
  }

  // One job at a time, whoever asks. One that failed may have left anything behind, so there is no job after it.
  let last = Promise.resolve();
  let broken = null;
  return {
    run: (job) =>
      (last = last.catch(() => {}).then(async () => {
        if (broken !== null) throw new Error(`an earlier job failed here: ${broken}`);
        return await run(job).catch((error) => {
          broken = messageOf(error);
          throw error;
        });
      })),
  };
}

const [, port, source] = process.argv;
if (/^\d+$/.test(port ?? "") && source !== undefined) {
  // PostgreSQL refuses to run as root, and nothing here needs to be.
  if (process.getuid?.() === 0) {
    process.setgroups([]);
    process.setgid("postgres");
    process.setuid("postgres");
  }
  process.on("SIGTERM", () => process.exit(0));
  process.umask(0o077);
  // A machine that could not start its application answers all the same, and every answer says why.
  const agent = await createAgent(JSON.parse(source)).catch((error) => {
    console.error(messageOf(error));
    return { run: () => Promise.reject(new Error(`the machine has no application to ask: ${messageOf(error)}`)) };
  });
  const server = createServer((asked, response) => {
    let text = "";
    asked.setEncoding("utf8");
    asked.on("data", (chunk) => (text += chunk));
    asked.on("end", async () => {
      const answer = (code, value) => response.writeHead(code, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(value));
      try {
        answer(200, await agent.run(JSON.parse(text)));
      } catch (error) {
        answer(500, { error: messageOf(error) });
      }
    });
  });
  server.listen(Number(port), "127.0.0.1", () => console.log(JSON.stringify({ listening: server.address().port })));
}
