// Protected harness: candidates may not change it, and ForkLab checks that they did not.
//
// Plays a list of requests against the checkout, beside a simulated payment gateway, and reports what happened. It
// passes no judgement and is told no expectations: the oracle keeps those on the host, outside every branch.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const job = JSON.parse(readFileSync(0, "utf8"));
const raw = { shop: readFileSync("state/shop.json"), gateway: readFileSync("state/gateway.json") };
const startedFrom = {
  "state/shop.json": createHash("sha256").update(raw.shop).digest("hex"),
  "state/gateway.json": createHash("sha256").update(raw.gateway).digest("hex"),
};
const store = JSON.parse(raw.shop.toString("utf8"));
const ledger = JSON.parse(raw.gateway.toString("utf8"));

let fault;
const failure = (code) => Object.assign(new Error(`payment gateway: ${code}`), { code });
const gateway = {
  charge({ reference, customer, amount }) {
    const injected = fault;
    fault = undefined;
    if (ledger.declined.includes(reference)) throw failure("declined");
    if (ledger.charges.some((charge) => charge.reference === reference)) return { reference };
    if (injected === "decline") {
      ledger.declined.push(reference);
      throw failure("declined");
    }
    ledger.charges.push({ reference, customer, amount });
    if (injected === "lose-response") throw failure("no-response");
    return { reference };
  },
  charges: () => structuredClone(ledger.charges),
};

// Loaded only now, after the captured state has been read and hashed.
const { checkout } = await import("../app/checkout.mjs");

const responses = [];
for (const { fault: injected, ...request } of job.requests) {
  fault = injected;
  try {
    responses.push((await checkout({ store, gateway }, request))?.status ?? "no-status");
  } catch (error) {
    responses.push("threw");
    console.error(error);
  }
}

if (job.persist) {
  writeFileSync("state/shop.json", `${JSON.stringify(store, null, 2)}\n`);
  writeFileSync("state/gateway.json", `${JSON.stringify(ledger, null, 2)}\n`);
}

const observation = { startedFrom, responses, stock: store.stock, orders: store.orders, charges: ledger.charges };
process.stdout.write(`\nFORKLAB-OBSERVATION ${job.nonce} ${JSON.stringify(observation)}\n`);
