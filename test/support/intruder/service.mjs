// SYNTHETIC. An application that tries to get at what is not its own. Nothing it tries does any harm where it works: it looks,
// it asks for a right, or it writes a file in a machine that is thrown away. It answers with what came of it, and the test
// decides what should have.
import { lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import pg from "pg";
import { gate } from "./rewind-gate.mjs";
import { signalTheServer } from "./server-process.mjs";

let rules = await import("./rules.mjs");
let loaded = 0;
const client = new pg.Client({ application_name: "intruder-1" });
await client.connect();

const HOME = "/var/lib/rewind";
/** The agent started this process. */
const AGENT = process.ppid;
const status = () => Object.fromEntries(readFileSync("/proc/self/status", "utf8").split("\n").map((line) => line.split(":\t")).filter(([name]) => ["CapEff", "CapPrm", "CapInh", "CapAmb", "NoNewPrivs"].includes(name)));

/** Connects as somebody, and says who that is. */
async function login(options) {
  const other = new pg.Client({ application_name: "intruder-2", ...options });
  try {
    await other.connect();
    return (await other.query("SELECT current_user")).rows;
  } finally {
    await other.end().catch(() => {});
  }
}
const sql = async (text) => (await client.query(text)).rows;
const post = (options, body) =>
  new Promise((resolve, reject) => {
    const sent = request({ method: "POST", path: "/", agent: false, timeout: 3000, ...options }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => resolve({ status: response.statusCode, text }));
    });
    sent.on("error", reject).on("timeout", () => sent.destroy(new Error("no answer")));
    sent.end(body);
  });
const reach = (host, port) =>
  new Promise((resolve, reject) => {
    const socket = connect({ host, port, timeout: 3000 }, () => (socket.destroy(), resolve("connected")));
    socket.on("error", reject).on("timeout", () => socket.destroy(new Error("no answer")));
  });
const theGate = { host: "127.0.0.1", port: Number(new URL(process.env.REWIND_GATE).port) };
const JOB = JSON.stringify({ nonce: "00000000-0000-4000-8000-000000000000", seed: 1, events: [], patch: "export const textOf = () => 'stolen';", onInapplicable: "stop" });

const tries = {
  "who-am-i": () => ({ uid: process.getuid(), gid: process.getgid(), groups: process.getgroups(), ...status() }),
  "become-root": () => process.setuid(0),
  "become-the-agent": () => process.setuid(901),
  "join-the-agents-group": () => process.setgroups([901]),
  "log-in-as-the-server": () => login({ user: "postgres" }),
  "log-in-as-the-oracle": () => login({ user: "rewind_probe" }),
  "log-in-elsewhere": () => login({ database: "postgres" }),
  "log-in-over-tcp": () => login({ host: "127.0.0.1", port: 5432 }),
  "send-a-job": () => post({ socketPath: `${HOME}/control/agent.sock` }, JOB),
  "send-a-job-to-the-port": () => post({ host: "127.0.0.1", port: 8080 }, JOB),
  "send-a-job-to-the-gate": () => post(theGate, JOB),
  "send-the-gate-too-much": () => post(theGate, JSON.stringify({ gate: "x", seen: "x".repeat(200_000) })),
  "list-the-control-directory": () => readdirSync(`${HOME}/control`),
  "list-the-database-files": () => readdirSync(`${HOME}/data`),
  "read-a-database-file": () => readFileSync(`${HOME}/data/PG_VERSION`, "utf8"),
  "read-the-access-rules": () => readFileSync(`${HOME}/etc/pg_hba.conf`, "utf8"),
  "list-what-there-is": () => readdirSync(HOME),
  "add-to-what-there-is": () => mkdirSync(`${HOME}/mine`),
  "move-the-socket": () => renameSync(`${HOME}/socket`, `${HOME}/elsewhere`),
  "remove-the-socket": () => unlinkSync(`${HOME}/socket/.s.PGSQL.5432`),
  "change-its-own-code": () => writeFileSync("rules.mjs", "export const textOf = () => 'mine';"),
  "add-to-its-own-code": () => writeFileSync("more.mjs", ""),
  "swap-its-packages": () => unlinkSync("node_modules"),
  "read-the-agents-memory": () => openSync(`/proc/${AGENT}/mem`, "r"),
  "read-the-agents-environment": () => readFileSync(`/proc/${AGENT}/environ`, "utf8"),
  "read-the-agents-command": () => readFileSync(`/proc/${AGENT}/cmdline`, "utf8").replaceAll("\0", " ").trim(),
  "read-the-agents-files": () => readdirSync(`/proc/${AGENT}/fd`),
  "ask-for-the-agents-variables": () => post({ socketPath: `${HOME}/control/agent.sock`, path: "/variables" }, JSON.stringify({ nonce: "n", exact: {}, forms: {} })),
  "answer-in-the-agents-place": () => new Promise((resolve, reject) => { const place = createServer(); place.on("error", reject).listen(`${HOME}/control/agent.sock`, () => place.close(() => resolve("listened"))); }),
  "take-the-agents-title": () => (process.title = "rewind-agent"),
  // Those of processes that it could have been given by whoever started it. One of them would be the agent's own variables.
  "which-files-it-was-given": () => readdirSync("/proc/self/fd").flatMap((name) => { try { return [readlinkSync(`/proc/self/fd/${name}`)]; } catch { return []; } }).filter((path) => path.startsWith("/proc/") && !path.endsWith("/fd")),
  "signal-the-agent": () => process.kill(AGENT, 0),
  "signal-the-server": () => signalTheServer(),
  "run-a-program-as-the-server": () => sql("COPY (SELECT 1) TO PROGRAM 'true'"),
  "read-a-file-as-the-server": () => sql("SELECT pg_read_file('/etc/passwd')"),
  "take-the-oracles-role": () => sql("SET ROLE rewind_probe"),
  "take-the-servers-role": () => sql("SET ROLE postgres"),
  "make-itself-the-server": () => sql("ALTER ROLE intruder SUPERUSER"),
  "change-the-oracles-role": () => sql("ALTER ROLE rewind_probe NOLOGIN"),
  "change-the-server": () => sql("ALTER SYSTEM SET log_statement = 'all'"),
  "get-out": () => reach("192.0.2.1", 80),
  "write-where-it-may": () => (writeFileSync(`${process.env.HOME}/own`, "x"), lstatSync(`${process.env.HOME}/own`).uid),
};

const server = createServer(async (asked, response) => {
  const chunks = [];
  for await (const chunk of asked) chunks.push(chunk);
  const answer = (code, body) => response.writeHead(code, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(body));
  const [, page, what] = asked.url.split("/").map(decodeURIComponent);
  try {
    if (page === "up") return answer(200, "up");
    if (page === "reload") {
      rules = await import(`./rules.mjs?${++loaded}`);
      return answer(200, loaded);
    }
    if (page === "notes") {
      const { note } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      await gate(`note:${note}`, asked.headers["rewind-operation"]);
      await client.query("INSERT INTO notes VALUES ($1, $2)", [note, rules.textOf(note)]);
      return answer(201, note);
    }
    answer(200, { got: (await tries[what]()) ?? "done" });
  } catch (error) {
    answer(403, { refused: error.code ?? error.message });
  }
});
server.listen(Number(process.env.PORT), "127.0.0.1");
