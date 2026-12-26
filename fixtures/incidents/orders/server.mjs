// SYNTHETIC. A small shop as an HTTP service on PostgreSQL. It has two database sessions, and an order keeps one of them
// for its whole transaction. When both are taken, the shop is busy and says so.
//
// Written to be replayed in two places only: an order stops at a gate after it has read the stock, and the rules in
// `orders.mjs` can be loaded again. Without REWIND_GATE in the environment, there is neither.
import { createServer } from "node:http";
import pg from "pg";
import { gate } from "./rewind-gate.mjs";

let rules = await import("./orders.mjs");
let loaded = 0;

class Refused extends Error {
  constructor(status, body) {
    super(body.error);
    Object.assign(this, { status, body });
  }
}

const sessions = [];
for (const name of ["shop-1", "shop-2"]) {
  // Everything else about the connection is in the environment: PGHOST, PGUSER, PGDATABASE.
  const client = new pg.Client({ application_name: name });
  await client.connect();
  sessions.push({ client, busy: false });
}

/** Does something on a session of its own. */
async function onSession(work) {
  const session = sessions.find(({ busy }) => !busy);
  if (session === undefined) throw new Refused(503, { error: "busy" });
  session.busy = true;
  try {
    return await work(session.client);
  } finally {
    session.busy = false;
  }
}

/** All of it, or nothing. */
async function inTransaction(client, begin, work) {
  await client.query(begin);
  try {
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

const isLine = (line) => typeof line?.sku === "string" && Number.isInteger(line.quantity) && line.quantity > 0;

async function place(operation, { order, lines }) {
  const whole = typeof order === "string" && Array.isArray(lines) && lines.length > 0 && lines.every(isLine) && new Set(lines.map(({ sku }) => sku)).size === lines.length;
  if (!whole) throw new Refused(400, { error: "an order needs an id, and lines of different things" });
  // Always in the same order, so that two orders of the same things cannot wait for each other.
  const sorted = [...lines].sort((a, b) => (a.sku < b.sku ? -1 : 1));
  return await onSession((client) =>
    inTransaction(client, rules.begin, async () => {
      const { rowCount } = await client.query("SELECT 1 FROM orders WHERE id = $1", [order]);
      // The customer sent it again. There is one order, however often it comes.
      if (rowCount > 0) return { status: 200, body: { order, status: "confirmed before" } };
      const seen = await rules.readStock(client, sorted);
      const missing = sorted.filter(({ sku, quantity }) => (seen[sku] ?? 0) < quantity).map(({ sku }) => sku);
      if (missing.length > 0) throw new Refused(409, { order, error: "sold out", missing });
      // Here a real shop would work out the postage, or ask whether the card is good.
      await gate(`order:${order}:stock-read`, operation, seen);
      await client.query("INSERT INTO orders (id) VALUES ($1)", [order]);
      for (const { sku, quantity } of sorted) await client.query("INSERT INTO order_lines (order_id, sku, quantity) VALUES ($1, $2, $3)", [order, sku, quantity]);
      const soldOut = await rules.reserve(client, order, sorted, seen);
      if (soldOut.length > 0) throw new Refused(409, { order, error: "sold out", missing: soldOut });
      return { status: 201, body: { order, status: "confirmed" } };
    }),
  );
}

const routes = {
  "GET /health": async () => ({ status: 200, body: { ok: true } }),
  "GET /catalog": async () => onSession(async (client) => ({ status: 200, body: (await client.query("SELECT sku, price, available > 0 AS buyable FROM stock ORDER BY sku")).rows })),
  "POST /orders": async ({ operation, body }) => place(operation, body),
  "POST /deliveries": async ({ body: { sku, units } }) =>
    onSession((client) =>
      inTransaction(client, "BEGIN", async () => {
        await client.query("INSERT INTO deliveries (sku, units) VALUES ($1, $2)", [sku, units]);
        await client.query("UPDATE stock SET available = available + $2 WHERE sku = $1", [sku, units]);
        return { status: 201, body: { sku, units } };
      }),
    ),
  "PUT /prices": async ({ rest, body: { price } }) =>
    onSession(async (client) => {
      const { rowCount } = await client.query("UPDATE stock SET price = $2 WHERE sku = $1", [rest, price]);
      if (rowCount === 0) throw new Refused(404, { error: "no such thing" });
      return { status: 200, body: { sku: rest, price } };
    }),
};
if (process.env.REWIND_GATE) {
  routes["POST /rewind"] = async () => {
    rules = await import(`./orders.mjs?${++loaded}`);
    return { status: 200, body: { loaded } };
  };
}

const server = createServer((request, response) => {
  let text = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => (text += chunk));
  request.on("end", async () => {
    const answer = ({ status, body }) => response.writeHead(status, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(body));
    try {
      const [, first, rest] = request.url.split("/").map(decodeURIComponent);
      const route = routes[`${request.method} /${first}`];
      if (route === undefined) throw new Refused(404, { error: "no such page" });
      answer(await route({ rest, body: text === "" ? {} : JSON.parse(text), operation: request.headers["rewind-operation"] }));
    } catch (error) {
      if (error instanceof Refused) return answer(error);
      // The code says what kind of thing went wrong in the database, and the message may say more than a customer should read.
      console.error(error);
      answer({ status: 500, body: { error: "internal", ...(typeof error.code === "string" ? { code: error.code } : {}) } });
    }
  });
});
server.listen(Number(process.env.PORT), "127.0.0.1");
