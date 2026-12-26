// TEST ONLY. A second application on the adapter `http-postgres`, written from guides/adapters.md alone. It shares nothing
// with the shop: CommonJS, three database sessions, a bug of another kind, and a gate asked for with a plain HTTP request
// and not with the helper.
const http = require("node:http");
const { Client } = require("pg");

let rules = require("./rules.cjs");
const LEFT = "SELECT budget - (SELECT coalesce(sum(amount), 0) FROM redemptions WHERE campaign = c.id)::int AS left FROM campaigns c WHERE id = $1";

const hold = (gate, operation, seen) =>
  new Promise((resolve, reject) => {
    if (!process.env.REWIND_GATE) return resolve();
    http.request(process.env.REWIND_GATE, { method: "POST", agent: false, headers: { "rewind-operation": operation } }, (response) => (response.statusCode === 200 ? response.resume().on("end", resolve) : reject(new Error("refused")))).on("error", reject).end(JSON.stringify({ gate, seen }));
  });

async function redeem(session, operation, wanted) {
  await session.query(rules.begin);
  try {
    const { rows: [campaign] } = await session.query(LEFT, [wanted.campaign]);
    if (campaign.left < wanted.amount) return [402, "the budget is spent"];
    await hold(`budget-read:${wanted.voucher}`, operation, campaign);
    if (!(await rules.spend(session, wanted))) return [402, "the budget was spent meanwhile"];
    await session.query("COMMIT");
    return [201, "redeemed"];
  } finally {
    // Nothing to do after a COMMIT. PostgreSQL says so in a warning.
    await session.query("ROLLBACK");
  }
}

async function handle(tills, request, body) {
  if (request.url === "/up") return [200, "up"];
  if (request.url === "/reload" && process.env.REWIND_GATE) {
    delete require.cache[require.resolve("./rules.cjs")];
    rules = require("./rules.cjs");
    return [200, "read again"];
  }
  const till = tills.shift();
  if (till === undefined) return [503, "every till is busy"];
  try {
    if (request.method === "POST") return await redeem(till, request.headers["rewind-operation"], JSON.parse(body));
    return [200, (await till.query(LEFT, [request.url.split("/")[2]])).rows];
  } finally {
    tills.push(till);
  }
}

(async () => {
  const tills = ["till-a", "till-b", "till-c"].map((application_name) => new Client({ application_name }));
  for (const till of tills) await till.connect();
  http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const [status, said] = await handle(tills, request, body).catch((error) => [500, error.code ?? error.message]);
    response.writeHead(status).end(JSON.stringify(said));
  }).listen(process.env.PORT, "127.0.0.1");
})();
