// SYNTHETIC. A small shop as an HTTP service on PostgreSQL. A checkout goes through three transactions: the units are held, the
// order is marked as paid, and the units are taken off the stock. Between them it keeps no session, since it waits for others
// there: for the bank, and for everything that hangs on an order being paid.
//
// Written to be replayed in two places only: a checkout stops at a gate in each of those two pauses, and the rules in
// `holds.mjs` can be loaded again. Without REWIND_GATE in the environment, there is neither.
import { createServer } from "node:http";
import pg from "pg";
import { gate } from "./rewind-gate.mjs";

let rules = await import("./holds.mjs");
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

/** Does something in one transaction, on a session of its own: all of it, or nothing. */
async function inTransaction(work) {
  const session = sessions.find(({ busy }) => !busy);
  if (session === undefined) throw new Refused(503, { error: "busy" });
  session.busy = true;
  try {
    await session.client.query("BEGIN");
    try {
      const result = await work(session.client);
      await session.client.query("COMMIT");
      return result;
    } catch (error) {
      await session.client.query("ROLLBACK");
      throw error;
    }
  } finally {
    session.busy = false;
  }
}

async function checkout(operation, { order, sku, quantity }) {
  if (typeof order !== "string" || typeof sku !== "string" || !Number.isInteger(quantity) || quantity < 1) throw new Refused(400, { error: "an order needs an id, a thing and how many of it" });
  if (!(await inTransaction((client) => rules.hold(client, order, sku, quantity)))) throw new Refused(409, { order, error: "sold out" });
  // Here a real shop asks the bank whether the card is good.
  await gate(`order:${order}:card`, operation, { order, status: "pending" });
  if (!(await inTransaction((client) => rules.pay(client, order)))) throw new Refused(409, { order, error: "cancelled" });
  // Here a real shop does whatever hangs on an order being paid: it writes a mail, tells the accounts, calls every extension.
  await gate(`order:${order}:paid`, operation, { order, status: "paid" });
  await inTransaction((client) => rules.settle(client, order));
  return { status: 201, body: { order, status: "paid" } };
}

const routes = {
  "GET /health": async () => ({ status: 200, body: { ok: true } }),
  "GET /catalog": async () => ({ status: 200, body: (await inTransaction((client) => client.query("SELECT sku, price FROM stock ORDER BY sku"))).rows }),
  "POST /checkouts": async ({ operation, body }) => checkout(operation, body),
  "DELETE /orders": async ({ rest }) => {
    if (!(await inTransaction((client) => rules.cancel(client, rest)))) throw new Refused(409, { order: rest, error: "too late" });
    return { status: 200, body: { order: rest, status: "cancelled" } };
  },
  "POST /deliveries": async ({ body: { sku, units } }) =>
    inTransaction(async (client) => {
      await client.query("INSERT INTO deliveries (sku, units) VALUES ($1, $2)", [sku, units]);
      await client.query("UPDATE stock SET on_hand = on_hand + $2 WHERE sku = $1", [sku, units]);
      return { status: 201, body: { sku, units } };
    }),
  "PUT /prices": async ({ rest, body: { price } }) =>
    inTransaction(async (client) => {
      const { rowCount } = await client.query("UPDATE stock SET price = $2 WHERE sku = $1", [rest, price]);
      if (rowCount === 0) throw new Refused(404, { error: "no such thing" });
      return { status: 200, body: { sku: rest, price } };
    }),
};
if (process.env.REWIND_GATE) {
  routes["POST /rewind"] = async () => {
    rules = await import(`./holds.mjs?${++loaded}`);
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
