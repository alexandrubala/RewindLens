// Runs inside a machine as its own command. It starts a real PostgreSQL server and one HTTP application, and then takes
// jobs: requests to send to that application, and gates to open. It holds every request that has no answer yet, so the
// requests under way are part of what a capture of the machine captures.
//
// It judges nothing. It reads the database with `psql`, as a role of its own that can write nothing, and reports what it
// found. The application's own driver, connections and code have no part in that.
//
// PostgreSQL, the application and this agent are three users of the machine, and none can touch what is another's. Giving
// each its user takes root. So the machine's command starts as root, does that, starts the application and is root no more
// from there on, before the application was sent anything. SECURITY.md says what this keeps out, and what it does not.
//
// What makes a replay repeatable is that one event at a time is sent and played out before the next. "Played out" means
// that every request under way was answered, or waits at a gate, or waits in PostgreSQL for a lock that a transaction
// waiting at a gate holds. Anything else, such as an application that hangs, ends in an error and never in a finding. So does
// a wait of which it cannot be told whose it is: `attribute` below says when it can.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** Root's, and nobody else can list it or make anything in it. What is in it belongs to one user each. */
const HOME = "/var/lib/rewind";
/** The one directory with PostgreSQL's socket. The application and the agent can enter it, and PostgreSQL listens nowhere else. */
const SOCKET = join(HOME, "socket");
/** Where jobs are taken. Only the agent's own user can enter it, so the application cannot send any. */
const CONTROL = join(HOME, "control");
const JOBS = join(CONTROL, "agent.sock");
const PROBE = "rewind_probe";
/** The names of the three users in the image. */
const USERS = { postgres: "postgres", agent: "rewind", app: "rewind-app" };
/** Where the image keeps the packages that applications may import. */
const PACKAGES = "/opt/rewind/node_modules";
const MOST_ANSWER_BYTES = 256 * 1024;
const MOST_GATE_BYTES = 64 * 1024;
const MOST_JOB_BYTES = 2 * 1024 * 1024;
/** Of all that is told of the database and the answers. The side that asks takes 4 MiB. */
const MOST_REPORT_BYTES = 3 * 1024 * 1024;
const MOST_EVENTS = 1000;
const MOST_JOBS_WAITING = 4;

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

/** Tells whether a session did anything meanwhile. It did not, while this is the same. */
export const markOf = ({ state, asked, changed }) => JSON.stringify([state, asked, changed]);

/**
 * Which request waits in which session. PostgreSQL knows nothing of requests, and as many waiting sessions as requests prove
 * nothing: one request can wait in two of them while another one is still at work. So only what follows is believed.
 *
 * - A request that waited in a session waits there still, when that session has done nothing since.
 * - When only one request did anything since the last rest, what is new in the database is its own.
 * - When several did, each has to be in the session in which it was before.
 *
 * `running` are the requests with no answer and at no gate, `moved` the numbers of those that an event or a gate or an answer
 * is known to have moved, `before` the marks of the sessions at the last rest. Gives the session of each running request, or
 * `why` they are not all known to wait. An application that uses two sessions for one request at a time is never at rest here.
 */
export function attribute({ running, moved, before, sessions }) {
  const resting = restingSessions(sessions);
  const named = (pids) => sessions.filter(({ pid }) => pids.has(pid)).map(({ name }) => name).sort().join(", ");
  const tasks = running.map(({ task }) => task).join(", ");
  if (resting.size < running.length) return { why: null };
  if (resting.size > running.length) return { why: `${resting.size} sessions wait for locks (${named(resting)}) and ${running.length} ${running.length === 1 ? "request does" : "requests do"} (${tasks}). A request can use only one session at a time here` };
  const unchanged = new Set(sessions.filter((session) => before.get(session.pid) === markOf(session)).map(({ pid }) => pid));
  const fresh = sessions.filter(({ pid, state }) => state !== "idle" && !unchanged.has(pid));
  if (fresh.some(({ pid, state }) => state === "active" && !resting.has(pid))) return { why: null };
  const active = running.filter(({ session }) => session === null || !resting.has(session) || !unchanged.has(session));
  const movers = new Set([...moved, ...active.map(({ number }) => number)]);
  const found = new Map(running.map(({ number, session }) => [number, session]));
  if (movers.size === 1 && active.length === 1) {
    if (fresh.length > 1) return { why: `${active[0].task} is in ${fresh.length} sessions at once (${named(new Set(fresh.map(({ pid }) => pid)))}). A request can use only one session at a time here` };
    found.set(active[0].number, fresh[0]?.pid ?? null);
  }
  const theirs = new Set(found.values());
  if (theirs.size !== running.length || [...theirs].some((pid) => !resting.has(pid))) {
    return { why: `${running.length} requests (${tasks}) and as many sessions (${named(resting)}) wait, and which one waits where cannot be told, since several went on at the same time` };
  }
  return { found };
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

/** Who is who in the machine's image. Without all three nothing could be kept apart, and then there is no way on. */
export function usersIn(passwd) {
  const lines = passwd.split("\n").map((line) => line.split(":"));
  const users = Object.fromEntries(
    Object.entries(USERS).map(([who, name]) => {
      const [, , uid, gid] = lines.find(([each]) => each === name) ?? [];
      if (!(Number(uid) > 0 && Number(gid) > 0)) throw new Error(`the machine's image has no user ${name} of its own. Build it again from guest/postgres`);
      return [who, { uid: Number(uid), gid: Number(gid) }];
    }),
  );
  if (new Set(Object.values(users).map(({ uid }) => uid)).size !== 3) throw new Error("two of the machine's users are one and the same");
  return users;
}

const give = (path, uid, gid, mode) => {
  // In this order. Afterwards it is not root's any more, and root has no right here to change what is another's.
  chmodSync(path, mode);
  chownSync(path, uid, gid);
};

/** Reads one job, or says what is wrong with it. Whoever asks is trusted, and what comes in is looked at all the same. */
export function jobOf(text) {
  const refuse = (why) => {
    throw new Error(`this is no job: ${why}`);
  };
  const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
  let job;
  try {
    job = JSON.parse(text);
  } catch {
    return refuse("it is not JSON");
  }
  if (!isRecord(job)) return refuse("it is no object");
  const { nonce, events, patch, onInapplicable } = job;
  if (typeof nonce !== "string" || !/^[\w-]{1,100}$/.test(nonce)) return refuse("it has no nonce");
  if (!Array.isArray(events) || events.length > MOST_EVENTS) return refuse(`it needs a list of at most ${MOST_EVENTS} events`);
  for (const event of events) {
    const { id, action, args } = isRecord(event) ? event : {};
    if (typeof id !== "string" || typeof action !== "string" || !isRecord(args)) return refuse("an event needs an id, an action and its arguments");
    if (Object.values(args).some((arg) => !["string", "number", "boolean"].includes(typeof arg))) return refuse(`the arguments of ${id} have to be texts, numbers, true or false`);
  }
  if (patch !== null && typeof patch !== "string") return refuse("its patch is neither a text nor null");
  if (onInapplicable !== "stop" && onInapplicable !== "skip") return refuse("it does not say what to do about an event that cannot happen");
  return { nonce, events, patch, onInapplicable };
}

/** The whole body of a request, or null when it is longer than `most`. Then the rest is read as well, and kept nowhere. */
const bodyOf = (asked, most) =>
  new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    asked.on("data", (chunk) => {
      size += chunk.length;
      if (size <= most) chunks.push(chunk);
      else chunks = [];
    });
    asked.on("error", reject);
    asked.on("end", () => resolve(size > most ? null : Buffer.concat(chunks).toString("utf8")));
  });

/** What a program needs so that it runs as `user`, for good: with no other groups, and with no way to more rights. */
const as = (user, [program, ...args]) => ({ program: user === undefined ? program : "setpriv", args: user === undefined ? args : ["--nnp", "--", program, ...args], ids: user ?? {} });

/** A program that runs on in the background as `user`, with the end of what it said. */
function background(name, command, user, options) {
  const { program, args, ids } = as(user, command);
  const child = spawn(program, args, { ...options, ...ids, stdio: ["ignore", "pipe", "pipe"] });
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

/** Runs a command to its end, as `user` where one is given. Rejects with what it said when it fails, takes too long or says too much. */
async function toEnd(command, { input = "", env, timeoutMs, user }) {
  const { program, args, ids } = as(user, command);
  const child = spawn(program, args, { env, ...ids, cwd: "/", stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let errors = "";
  let stopped = null;
  const stop = (why) => {
    stopped ??= why;
    child.kill("SIGKILL");
  };
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    if (out.length + chunk.length > MOST_REPORT_BYTES) stop(`it gave more than ${MOST_REPORT_BYTES} bytes`);
    else out += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => (errors = (errors + chunk).slice(-64 * 1024)));
  child.stdin.on("error", () => {});
  child.stdin.end(input);
  const timer = setTimeout(() => stop(`it took longer than ${timeoutMs} ms`), timeoutMs);
  // While this is root in a container it has no right to end another user's program. Then that is an error here all the same.
  const code = await new Promise((resolve, reject) => child.on("error", reject).on("close", resolve)).catch((error) => {
    if (stopped === null) throw error;
    return null;
  });
  clearTimeout(timer);
  if (stopped !== null) throw new Error(`${command[0]} was stopped: ${stopped}`);
  if (code !== 0) throw new Error(`${command[0]} ended with ${code === null ? "a signal" : `code ${code}`}: ${telling(errors)}`);
  return out;
}

/** The kernel's own word for when a process started. Another process with the same number has another one. */
const startOf = (pid) => Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1).split(" ")[19]);

/**
 * What the kernel has of how this process was started. It is taken first of all: later its command reads as its title, and its
 * variables can be opened by nobody who has not every right. What was opened before stays open, and no program started here gets it.
 */
const startedWith = () => {
  const line = readFileSync("/proc/self/cmdline");
  return { environ: openSync("/proc/self/environ", "r"), command: createHash("sha256").update(line.subarray(line.indexOf(0) + 1)).digest("hex"), start: startOf("self") };
};

/** All of a file that is open, from its beginning, as it is now. */
function wholeOf(file) {
  const chunks = [];
  for (let size = 0; ; ) {
    const chunk = Buffer.alloc(16 * 1024);
    const read = readSync(file, chunk, 0, chunk.length, size);
    if (read === 0) return Buffer.concat(chunks).toString("utf8");
    chunks.push(chunk.subarray(0, read));
    size += read;
  }
}

/** Reads what is asked about the variables of this process: the one value of each that is known, and the form of what a system may give besides. */
export function variablesAsked(text) {
  let asked;
  try {
    asked = JSON.parse(text);
  } catch {}
  const areTexts = (value) => typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every((each) => typeof each === "string");
  if (typeof asked?.nonce !== "string" || !/^[\w-]{1,100}$/.test(asked.nonce) || !areTexts(asked.exact) || !areTexts(asked.forms)) throw new Error("this is no question about variables");
  return { nonce: asked.nonce, exact: asked.exact, forms: Object.fromEntries(Object.entries(asked.forms).map(([name, form]) => [name, new RegExp(form)])) };
}

/**
 * Which variables of this process are not as they should be, of those it was started with and of those it has now. It says names, and
 * never a value. A name that is not of the form that programs use could be anything, and is only counted.
 */
export function strangersIn({ exact, forms }, started, now) {
  const pairs = new Set([...started.split("\0").filter((pair) => pair !== ""), ...Object.entries(now).map(([name, value]) => `${name}=${value}`)]);
  const found = [...pairs].flatMap((pair) => {
    const at = pair.indexOf("=");
    const [name, value] = at < 0 ? ["", ""] : [pair.slice(0, at), pair.slice(at + 1)];
    if (Object.hasOwn(exact, name) ? exact[name] === value : Object.hasOwn(forms, name) && forms[name].test(value)) return [];
    return [{ name: /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) ? name : "", known: Object.hasOwn(exact, name) || Object.hasOwn(forms, name) }];
  });
  return { count: found.length, some: found.slice(0, 20) };
}

/** Makes the places for everything, each its owner's alone. Nothing of the application runs yet. */
function settle({ postgres, agent, app }) {
  mkdirSync(HOME, { recursive: true, mode: 0o711 });
  const home = lstatSync(HOME);
  if (!home.isDirectory() || home.uid !== 0) throw new Error(`${HOME} is not root's own directory`);
  if (readdirSync(HOME).length > 0) throw new Error("this machine was used before, and an incident starts on a new one");
  chmodSync(HOME, 0o711);
  for (const [name, uid, gid, mode] of [
    ["data", postgres.uid, postgres.gid, 0o700],
    // What PostgreSQL makes in here gets the directory's group, and that is how the application may use the socket.
    ["socket", postgres.uid, app.gid, 0o2710],
    ["control", agent.uid, agent.gid, 0o700],
    ["home", app.uid, app.gid, 0o700],
  ]) {
    mkdirSync(join(HOME, name));
    give(join(HOME, name), uid, gid, mode);
  }
}

/**
 * Who may be whom in the database, by the word of the kernel: PostgreSQL asks it which user is at the other end of the
 * socket. There are no passwords, and everything that is not in here is refused, the server's own role for the application
 * and any other database included.
 */
export const accessRules = ({ name, role }) => ({
  "pg_hba.conf": `local all "postgres" peer map=rewind\nlocal "${name}" "${role}" peer map=rewind\nlocal "${name}" "${PROBE}" peer map=rewind\n`,
  "pg_ident.conf": `rewind "${USERS.postgres}" "postgres"\nrewind "${USERS.app}" "${role}"\nrewind "${USERS.agent}" "${PROBE}"\n`,
});

/** Starts the server and puts the application's database and files in place. As root. Rejects with the reason when any of it fails. */
async function boot(bundle, users) {
  const { app, database, limits, files } = bundle;
  const env = { PATH: process.env.PATH, TZ: "UTC", LANG: "C.UTF-8" };
  const deadline = performance.now() + limits.bootMs;
  const left = () => Math.max(1, Math.ceil(deadline - performance.now()));
  const data = join(HOME, "data");
  const root = join(HOME, "app");
  settle(users);

  // Not synced once it is made, which matters only to a machine that crashes in its first second. Commits are, as always.
  await toEnd(["initdb", "--pgdata", data, "--username", "postgres", "--auth-local", "peer", "--auth-host", "reject", "--encoding", "UTF8", "--locale", "C", "--no-sync", "--no-instructions"], { env, timeoutMs: left(), user: users.postgres });
  // PostgreSQL reads its rules from here, and cannot change them.
  const rules = join(HOME, "etc");
  mkdirSync(rules);
  for (const [name, text] of Object.entries(accessRules(database))) {
    writeFileSync(join(rules, name), text);
    give(join(rules, name), 0, users.postgres.gid, 0o640);
  }
  give(rules, 0, users.postgres.gid, 0o750);
  const settings = {
    hba_file: join(rules, "pg_hba.conf"), ident_file: join(rules, "pg_ident.conf"),
    listen_addresses: "", unix_socket_directories: SOCKET, unix_socket_permissions: "0770", timezone: "UTC", log_timezone: "UTC",
    // Nothing may happen in the database that no event asked for.
    autovacuum: "off", jit: "off",
    // A guest's kernel need not have /dev/shm.
    dynamic_shared_memory_type: "mmap", shared_buffers: "32MB", max_connections: "24",
  };
  const postgres = background("PostgreSQL", ["postgres", "-D", data, ...Object.entries(settings).flatMap(([name, value]) => ["-c", `${name}=${value}`])], users.postgres, { env, cwd: "/" });

  /**
   * Every connection made here is a process and a connection of its own, and leaves nothing behind. `user` is who it is made
   * as, while this can still choose. PostgreSQL takes nobody for a role that is not theirs.
   */
  const psql = (role, name, sql, { user, flags = [] } = {}) =>
    toEnd(["psql", "--no-psqlrc", "--no-password", "--quiet", "--no-align", "--tuples-only", "--set", "ON_ERROR_STOP=1", ...flags, "--host", SOCKET, "--username", role, "--dbname", name], { env: { ...env, PGAPPNAME: PROBE }, input: sql, timeoutMs: limits.settleMs, user });
  const admin = (name, sql) => psql("postgres", name, sql, { user: users.postgres });

  for (;;) {
    if (postgres.ended !== null) throw new Error(postgres.ended);
    try {
      await admin("postgres", "SELECT 1;");
      break;
    } catch (error) {
      if (left() <= 1) throw new Error(`PostgreSQL did not answer in time: ${messageOf(error)}`);
      await sleep(50);
    }
  }
  // The role that looks sees every row, whatever policy the application puts on its tables, and looks where it is told to and
  // not into a schema that somebody named after it.
  await admin("postgres", `CREATE ROLE "${database.role}" LOGIN;\nCREATE ROLE ${PROBE} LOGIN BYPASSRLS IN ROLE pg_monitor, pg_read_all_data;\nALTER ROLE ${PROBE} SET default_transaction_read_only = on;\nALTER ROLE ${PROBE} SET search_path = pg_catalog, public;\nCREATE DATABASE "${database.name}" OWNER "${database.role}";`);
  await admin(database.name, `ALTER SCHEMA public OWNER TO "${database.role}";\nGRANT EXECUTE ON FUNCTION pg_control_system() TO ${PROBE};`);
  for (const { file, sql } of database.setup) {
    await psql(database.role, database.name, sql, { user: users.app, flags: ["--single-transaction"] }).catch((error) => {
      throw new Error(`${file} failed: ${messageOf(error)}`);
    });
  }

  // The agent's, so that a repair can be written. The application can read them, and change none.
  mkdirSync(root);
  const directories = new Set([root]);
  for (const [path, text] of Object.entries(files)) {
    for (let at = dirname(join(root, path)); !directories.has(at); at = dirname(at)) directories.add(at);
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, { flag: "wx" });
    give(join(root, path), users.agent.uid, users.app.gid, 0o640);
  }
  if (existsSync(PACKAGES)) symlinkSync(PACKAGES, join(root, "node_modules"));
  // From the innermost out, since root cannot enter what is not its own any more. Except to go through, which starting the
  // application in there takes: a program is given its directory before it is given its user.
  for (const each of [...directories].sort((a, b) => b.length - a.length)) give(each, users.agent.uid, users.app.gid, 0o751);
  return { env, root, postgres, psql, left };
}

/** From here on this is the agent's own user, and there is no way back. The application's group lets it reach the database's socket. */
function giveUpRoot({ agent, app }) {
  if (process.getuid() !== 0) return;
  process.setgroups([app.gid]);
  process.setgid(agent.gid);
  process.setuid(agent.uid);
  try {
    process.setuid(0);
  } catch {
    if (process.getuid() === agent.uid && process.geteuid() === agent.uid && process.getegid() === agent.gid) return;
  }
  throw new Error("this process is still root, or could be again");
}

/** `identity` is drawn when the process starts. A machine that started again, and did not carry on, has another one. */
export async function createAgent(bundle, users, identity = { instance: randomUUID(), pid: process.pid }) {
  const { app, database, actions, observe, invariants, limits } = bundle;
  const { env, root, postgres, psql, left } = await boot(bundle, users);
  /** Asks as the role that looks. `\\restrict` has psql take nothing but SQL after it, and only this key could end that. */
  const ask = (sql) => psql(PROBE, database.name, `\\restrict ${randomUUID().replaceAll("-", "")}\n${sql}`);

  /** Every request that was ever sent, in order. */
  const operations = [];
  /** The sessions as they were when all was at rest last, by their mark. */
  let atRest = new Map();
  let changes = 0;
  let wake = () => {};
  const changed = () => {
    changes++;
    wake();
  };

  // The gates. An operation that asks at one gets no answer until an event opens it.
  const gates = createServer(async (asked, answer) => {
    const refuse = (why, code = 409) => answer.writeHead(code, { "content-type": "text/plain", connection: "close" }).end(why);
    const text = await bodyOf(asked, MOST_GATE_BYTES).catch(() => null);
    if (text === null) return refuse(`a gate takes at most ${MOST_GATE_BYTES} bytes`, 413);
    const operation = operations[Number(asked.headers["rewind-operation"] || NaN) - 1];
    let said;
    try {
      said = JSON.parse(text);
    } catch {
      return refuse("a gate is asked for in JSON");
    }
    if (typeof said?.gate !== "string" || said.gate === "" || said.gate.length > 200) return refuse("a gate needs a name, of at most 200 characters");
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
  gates.maxConnections = 256;
  gates.requestTimeout = 30_000;
  await new Promise((resolve, reject) => gates.on("error", reject).listen(0, "127.0.0.1", resolve));

  // Everybody in a machine can read a process's command, and this one's holds the agent and the queries that judge.
  process.title = "rewind-agent";
  const service = background("the application", app.command, users.app, {
    cwd: root,
    env: { ...env, HOME: join(HOME, "home"), TMPDIR: join(HOME, "home"), PORT: String(app.port), PGHOST: SOCKET, PGUSER: database.role, PGDATABASE: database.name, REWIND_GATE: `http://127.0.0.1:${gates.address().port}/` },
  });
  giveUpRoot(users);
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
    JSON.parse(await ask(`SELECT coalesce(pg_catalog.json_agg(pg_catalog.json_build_object('pid', pid, 'name', application_name, 'state', state, 'asked', query_start, 'changed', state_change, 'blockers', pg_catalog.to_json(pg_catalog.pg_blocking_pids(pid)))), '[]') FROM pg_catalog.pg_stat_activity WHERE usename = ${quoted(database.role)};`));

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

  const TABLES = Object.entries(observe).map(([name, sql]) => `${quoted(name)}, (SELECT coalesce(pg_catalog.json_agg(r), '[]') FROM (\n${sql}\n) r)`);
  const INVARIANTS = Object.entries(invariants).map(([name, sql]) => `${quoted(name)}, (SELECT coalesce(pg_catalog.json_agg(r), '[]') FROM (\n${sql}\n) r)`);
  // One statement in one snapshot, so tables, invariants and sessions are of the same moment. PostgreSQL's own functions are
  // named in full, since the application may make others of the same name in its schema.
  const LOOK = `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT pg_catalog.json_build_object(
  'tables', pg_catalog.json_build_object(${TABLES.join(", ")}),
  'invariants', pg_catalog.json_build_object(${INVARIANTS.join(", ")}),
  'server', (SELECT pg_catalog.json_build_object('started', pg_catalog.pg_postmaster_start_time(), 'system', system_identifier::text) FROM pg_catalog.pg_control_system()),
  'sessions', (SELECT coalesce(pg_catalog.json_agg(pg_catalog.json_build_object(
      'name', application_name, 'state', state, 'statement', query, 'pid', pid, 'connected', backend_start, 'transaction', xact_start, 'asked', query_start, 'xid', backend_xid::text,
      'virtual', (SELECT virtualtransaction FROM pg_catalog.pg_locks l WHERE l.pid = a.pid AND l.locktype = 'virtualxid' LIMIT 1),
      'blockedBy', (SELECT coalesce(pg_catalog.json_agg(b.application_name ORDER BY b.application_name), '[]') FROM pg_catalog.pg_stat_activity b WHERE b.pid = ANY (pg_catalog.pg_blocking_pids(a.pid)))
    ) ORDER BY application_name, pid), '[]') FROM pg_catalog.pg_stat_activity a WHERE usename = ${quoted(database.role)}));
COMMIT;`;

  /** What the database holds, by its own word, and who waits for what. Changes nothing. */
  async function look() {
    if (ended() !== null) throw new Error(ended());
    const { tables, invariants: rows, server, sessions } = JSON.parse(await ask(LOOK));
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

  /** The operations that something happened to since `then`, by their number. The one that the event is about is among them. */
  const movedSince = (then, about) => new Set([about, ...operations.filter(({ gate, answer }, index) => then[index]?.gate !== gate || then[index]?.answer !== answer).map(({ number }) => number)]);

  /** Keeps what is known of who is in which session, now that nothing goes on. */
  function remember(sessions, moved, found) {
    const busy = new Set(sessions.filter(({ state }) => state !== "idle").map(({ pid }) => pid));
    const fresh = sessions.filter((session) => session.state !== "idle" && atRest.get(session.pid) !== markOf(session));
    for (const operation of operations) {
      if (operation.answer !== null) operation.session = null;
      else if (found.has(operation.number)) operation.session = found.get(operation.number);
      // At a gate. If nothing else happened, the one transaction that is new is its own.
      else if (moved.size === 1 && moved.has(operation.number)) operation.session = fresh.length === 1 ? fresh[0].pid : null;
      else if (!busy.has(operation.session)) operation.session = null;
    }
    atRest = new Map(sessions.map((session) => [session.pid, markOf(session)]));
  }

  /**
   * Waits until nothing goes on any more without an event. Rejects when that does not happen in time, or cannot be told.
   * `then` is how the operations were before the event, and `about` the number of the one that it began or let go on.
   */
  async function playOut(then, about) {
    const deadline = performance.now() + limits.settleMs;
    let unsure = null;
    for (;;) {
      if (ended() !== null) return;
      const running = operations.filter(({ answer, gate }) => answer === null && gate === null);
      if (running.length > 0 && performance.now() > deadline) {
        throw new Error(`the application did not come to rest within ${limits.settleMs} ms: ${unsure ?? `${running.map(({ task }) => task).join(", ")} got no answer, and waits neither at a gate nor for a lock that will be held`}`);
      }
      const seen = changes;
      if (running.length === 0) {
        const sessions = await sessionsNow().catch(async (error) => {
          if ((await endedByNow()) === null) throw error;
        });
        if (sessions === undefined || changes !== seen) continue;
        return remember(sessions, movedSince(then, about), new Map());
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 20);
        wake = () => (clearTimeout(timer), resolve());
        if (changes !== seen) wake();
      });
      wake = () => {};
      if (changes !== seen) continue;
      // All of them may be waiting in PostgreSQL. Its answer counts only when nothing has happened since it was asked.
      const sessions = await sessionsNow();
      if (changes !== seen) continue;
      const moved = movedSince(then, about);
      const { found, why } = attribute({ running, moved, before: atRest, sessions });
      if (found !== undefined) return remember(sessions, moved, found);
      unsure = why;
    }
  }

  function begin(action, args) {
    const task = String(fill(action.task, args));
    const operation = { number: operations.length + 1, task, gate: null, answer: null, session: null };
    operations.push(operation);
    const [method, path] = action.request;
    call(method, fill(path, args, (each) => encodeURIComponent(String(each))), action.body === undefined ? undefined : fill(action.body, args), { "rewind-operation": String(operation.number) }).then(
      (answer) => (operation.answer = answer),
      // The request is over, and nobody knows what came of it.
      (error) => (operation.answer = { status: 0, body: `the connection broke: ${messageOf(error)}` }),
    ).then(changed);
    return operation.number;
  }

  /** Opens the gate to the one whose request came first. Two at once would make their order a matter of luck. */
  function release(action, args) {
    const name = String(fill(action.release, args));
    const held = operations.find(({ gate }) => gate?.name === name);
    if (held === undefined) throw new Inapplicable(`nothing was waiting at ${name}`);
    const { gate } = held;
    held.gate = null;
    gate.open();
    return held;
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
        let about;
        if (action.release === undefined) about = begin(action, args);
        else {
          const { number, task } = release(action, args);
          step.resumed = [task];
          about = number;
        }
        await playOut(then, about);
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
  let waiting = 0;
  const taken = new Set();
  return {
    /** `gone` says whether whoever sent the job has hung up. Nobody would hear what became of it, so it is not begun then. */
    run: async (job, gone = () => false) => {
      if (taken.has(job.nonce)) throw new Error("this job was taken already, and is not done twice");
      if (waiting >= MOST_JOBS_WAITING) throw new Error(`${waiting} jobs are waiting here already`);
      taken.add(job.nonce);
      waiting++;
      last = last.catch(() => {}).then(async () => {
        waiting--;
        if (gone()) throw new Error("whoever sent this job is gone");
        if (broken !== null) throw new Error(`an earlier job failed here: ${broken}`);
        return await run(job).catch((error) => {
          broken = messageOf(error);
          throw error;
        });
      });
      return await last;
    },
  };
}

/**
 * Takes jobs, from whoever can enter the directory of the socket. The same can ask with which variables this process was started, at
 * an address of its own. That reads and changes nothing, waits for no job, and no application can ask it.
 */
function serveJobs(agent, port, born) {
  const server = createServer(async (asked, response) => {
    const answer = (code, value) => {
      const text = JSON.stringify(value);
      if (Buffer.byteLength(text) > MOST_REPORT_BYTES) return answer(500, { error: `what there is to report is longer than ${MOST_REPORT_BYTES} bytes` });
      response.writeHead(code, { "content-type": "application/json", connection: "close" }).end(text);
    };
    try {
      const text = await bodyOf(asked, MOST_JOB_BYTES);
      if (text === null) return answer(413, { error: `a job takes at most ${MOST_JOB_BYTES} bytes` });
      if (asked.url === "/variables") {
        let question;
        try {
          question = variablesAsked(text);
        } catch {
          return answer(400, { error: "this is no question about variables" });
        }
        const started = wholeOf(born.environ);
        const named = started.split("\0").filter((pair) => pair.startsWith("HOSTNAME=")).length === 1;
        return answer(200, { nonce: question.nonce, pid: process.pid, start: born.start, command: born.command, named, found: strangersIn(question, started, process.env) });
      }
      let job;
      try {
        job = jobOf(text);
      } catch (error) {
        return answer(400, { error: messageOf(error) });
      }
      answer(200, await agent.run(job, () => response.destroyed));
    } catch (error) {
      answer(500, { error: messageOf(error) });
    }
  });
  server.requestTimeout = 30_000;
  // The number is only said for whoever waits for this line. Nothing listens at that port.
  server.listen(JOBS, () => console.log(JSON.stringify({ listening: Number(port) })));
}

const [, port, source] = process.argv;
if (/^\d+$/.test(port ?? "") && source !== undefined) {
  process.on("SIGTERM", () => process.exit(0));
  process.umask(0o077);
  try {
    const born = startedWith();
    if (process.getuid() !== 0) throw new Error("the machine's command has to start as root, to give the application a user of its own. The image must not name another user");
    const users = usersIn(readFileSync("/etc/passwd", "utf8"));
    // A machine that could not start its application answers all the same, and every answer says why.
    const agent = await createAgent(JSON.parse(source), users).catch((error) => {
      console.error(messageOf(error));
      return { run: () => Promise.reject(new Error(`the machine has no application to ask: ${messageOf(error)}`)) };
    });
    giveUpRoot(users);
    serveJobs(agent, port, born);
  } catch (error) {
    // Without its users there is nothing here that could be trusted to answer.
    console.error(messageOf(error));
    process.exit(1);
  }
}
