// TEST ONLY. Requests that wait for locks in PostgreSQL, in as many ways as it takes to confuse whoever counts them: in one
// session or in two at once, and with work of their own between two locks that no database knows of.
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { gate } from "./rewind-gate.mjs";

const sessions = ["s-1", "s-2", "s-3", "s-4", "s-5", "s-6"].map((application_name) => new pg.Client({ application_name }));
for (const session of sessions) await session.connect();
const LOCK = "SELECT id FROM locks WHERE id = $1 FOR SHARE";

async function hold(session, operation, { name, lock }) {
  await session.query("BEGIN");
  await session.query("SELECT id FROM locks WHERE id = $1 FOR UPDATE", [lock]);
  await gate(`held:${name}`, operation, null);
  await session.query("COMMIT");
}

async function want(session, { name, first, then, how }) {
  await session.query("BEGIN");
  await session.query(LOCK, [first]);
  if (how === "slowly") await sleep(1200);
  if (how === "slowly-in-the-database") await session.query("SELECT pg_sleep(1.2)");
  if (how === "in-two-sessions") {
    const other = sessions.shift();
    await Promise.all([session.query(LOCK, [then]), other.query(LOCK, [then])]);
    sessions.push(other);
  } else await session.query(LOCK, [then]);
  await session.query("INSERT INTO taken VALUES ($1)", [name]);
  await session.query("COMMIT");
}

createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  if (request.method === "GET" || request.url === "/reload") return response.writeHead(200).end("{}");
  const session = sessions.shift();
  try {
    if (request.url === "/hold") await hold(session, request.headers["rewind-operation"], JSON.parse(body));
    else await want(session, JSON.parse(body));
    response.writeHead(200).end('"done"');
  } catch (error) {
    response.writeHead(500).end(JSON.stringify(error.code ?? error.message));
  } finally {
    sessions.push(session);
  }
}).listen(process.env.PORT, "127.0.0.1");
