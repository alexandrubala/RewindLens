import { join } from "node:path";
import { httpPostgres, stateOf } from "../adapters/http-postgres/adapter.ts";
import type { Failure } from "../causal/trace.ts";
import { canonicalJson, digestOf } from "../core/canonical.ts";
import { check, digestOfModule, happens, type Incident, type Observation } from "./incident.ts";

const { adapter, app, config } = httpPostgres(join(import.meta.dirname, "../../fixtures/incidents/orders"));

const read = (seen: Observation) => stateOf(seen, config);

/**
 * What the SQL invariants found, which PostgreSQL worked out on a connection of its own. The one that matters most is
 * counted a second time here, from the raw rows. Two judges that disagree are no judge.
 */
function judge(seen: Observation): Failure[] {
  const { tables, invariants } = read(seen);
  const unitsOf = (rows: readonly Readonly<Record<string, unknown>>[], sku: unknown, column: string) => rows.filter((row) => row["sku"] === sku).reduce((sum, row) => sum + Number(row[column]), 0);
  const oversold = tables["stock"]!.flatMap(({ sku }) => {
    const found = unitsOf(tables["reservations"]!, sku, "quantity");
    return found > unitsOf(tables["deliveries"]!, sku, "units") ? [{ invariant: "no-oversell", subject: String(sku), found }] : [];
  });
  const bySql = invariants.filter(({ invariant }) => invariant === "no-oversell");
  const inAnyOrder = (failures: readonly Failure[]) => failures.map(canonicalJson).sort().join();
  if (inAnyOrder(oversold) !== inAnyOrder(bySql)) throw new Error("the query for no-oversell and a count of the raw rows disagree");
  return [...invariants];
}

/** The books once all is done: which orders there are, what is left, and that nobody was told anything else. */
function settled(seen: Observation, confirmed: readonly string[], available: Readonly<Record<string, number>>, answers: Readonly<Record<string, number>>) {
  const { tables, answers: given } = read(seen);
  const last = Object.fromEntries(given.map(({ task, status }) => [task, status]));
  return [
    check("orders", [...confirmed].sort(), tables["orders"]!.map(({ id }) => id)),
    check("available", available, Object.fromEntries(tables["stock"]!.map(({ sku, available: left }) => [String(sku), left]))),
    check("answers", answers, Object.fromEntries(Object.keys(answers).map((order) => [order, last[`order ${order}`] ?? null]))),
    check("invariants", [], judge(seen)),
  ];
}

const placed = (order: string, sku: string, quantity: number) => ["order.placed", { order, sku, quantity }] as const;
const basket = (order: string, sku: string, quantity: number, sku2: string, quantity2: number) => ["basket.placed", { order, sku, quantity, sku2, quantity2 }] as const;
const continues = (order: string) => ["order.continues", { order }] as const;

const WRITES = `    await session.query("UPDATE stock SET available = $2 WHERE sku = $1", [sku, seen[sku] - quantity]);\n`;
const STALE = `    // BUG: this writes back a number that was worked out from an earlier read. Whatever was committed since is undone.\n`;
const GUARDED = `await session.query("UPDATE stock SET available = available - $2 WHERE sku = $1 AND available >= $2", [sku, quantity]);\n`;

export const ordersIncident: Incident = {
  id: "orders",
  title: "Synthetic shop on PostgreSQL: an order has read the stock in an open transaction and has not written yet",
  synthetic: true,
  adapter,
  app,
  oracleSha256: digestOf([digestOfModule(import.meta.filename), config.invariants]),
  // One vase is sold. Then an order of two mugs and the other vase reads that there is one, and is held there.
  warmUp: happens([placed("O-100", "VASE", 1), continues("O-100"), basket("O-101", "MUG", 2, "VASE", 1)]),
  warm: (seen) => {
    const { tables, sessions, gates } = read(seen);
    return [
      check("request-under-way", [{ key: "order:O-101:stock-read", task: "order O-101" }], seen.waiting),
      check("stock-it-has-read", [{ gate: "order:O-101:stock-read", task: "order O-101", seen: { MUG: 12, VASE: 1 } }], gates),
      // By PostgreSQL's own word, and not the shop's.
      check("transaction-is-open", { "shop-1": "idle in transaction", "shop-2": "idle" }, Object.fromEntries(sessions.map(({ name, state }) => [name, state]))),
      check("its-last-statement", "SELECT sku, available FROM stock WHERE sku = ANY ($1) ORDER BY sku", sessions.find(({ name }) => name === "shop-1")?.statement),
      check("nothing-of-it-is-written", ["O-100"], tables["orders"]!.map(({ id }) => id)),
      check("stock", { BOWL: 5, MUG: 12, PLATE: 8, VASE: 1 }, Object.fromEntries(tables["stock"]!.map(({ sku, available }) => [String(sku), available]))),
    ];
  },
  judge,
  interventions: [
    {
      id: "guarded-update",
      title: "Take the units off with one guarded UPDATE, and drop the whole order when a line gets none",
      hypothesis: "The number an order has read is out of date by the time it writes. Only the write itself can tell whether there is one left.",
      provenance: "fixture",
      edits: [
        { find: STALE + WRITES, replace: `    const { rowCount } = ${GUARDED}    if (rowCount === 0) return [sku];\n` },
      ],
    },
    {
      id: "lock-on-read",
      title: "Read the stock with SELECT … FOR UPDATE",
      hypothesis: "Two orders read the same number at once. With the rows locked from the read on, the second has to wait.",
      provenance: "fixture",
      edits: [{ find: "WHERE sku = ANY ($1) ORDER BY sku\"", replace: "WHERE sku = ANY ($1) ORDER BY sku FOR UPDATE\"" }],
    },
    {
      id: "repeatable-read",
      title: "Run every order at REPEATABLE READ",
      hypothesis: "PostgreSQL refuses an update of a row that changed since the transaction's snapshot, so the isolation level is enough.",
      provenance: "fixture",
      edits: [{ find: "export const begin = \"BEGIN\";", replace: "export const begin = \"BEGIN ISOLATION LEVEL REPEATABLE READ\";" }],
    },
    {
      id: "send-what-is-left",
      title: "Take the units off with a guarded UPDATE, and leave out a line that gets none",
      hypothesis: "Nothing is sold twice when the write is guarded. A customer would rather have most of an order than none of it.",
      provenance: "fixture",
      edits: [{ find: STALE + WRITES, replace: `    const { rowCount } = ${GUARDED}    if (rowCount === 0) continue;\n` }],
    },
  ],
  // O-103 gets the last vase. O-101 wanted it together with two mugs, and gets neither.
  afterRepair: (seen) =>
    settled(seen, ["O-100", "O-102", "O-103", "O-105"], { BOWL: 4, MUG: 18, PLATE: 5, VASE: 0 }, { "O-101": 409, "O-102": 201, "O-103": 200, "O-104": 409, "O-105": 201 }),
  ordinary: {
    // The held order goes through, both lines of it. Two orders of different things are under way at once, and both do too.
    events: happens([
      continues("O-101"), placed("O-120", "MUG", 1), basket("O-121", "PLATE", 2, "BOWL", 1), continues("O-121"), continues("O-120"),
      placed("O-122", "VASE", 1), ["stock.delivered", { sku: "VASE", units: 1 }], placed("O-123", "VASE", 1), continues("O-123"),
    ]),
    judge: (seen) =>
      settled(seen, ["O-100", "O-101", "O-120", "O-121", "O-123"], { BOWL: 4, MUG: 9, PLATE: 6, VASE: 0 }, { "O-101": 201, "O-120": 201, "O-121": 201, "O-122": 409, "O-123": 201 }),
  },
  cleanRoom: {
    // The race as a test would play it: both vases are there, two customers want both, and neither has begun yet.
    events: happens([placed("O-130", "VASE", 2), placed("O-131", "VASE", 2), continues("O-130"), continues("O-131")]),
    judge: (seen) => [check("one-order", ["O-130"], read(seen).tables["orders"]!.map(({ id }) => id)), check("invariants", [], judge(seen))],
  },
};
