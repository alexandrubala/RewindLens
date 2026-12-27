import { join } from "node:path";
import { httpPostgres, stateOf } from "../adapters/http-postgres/adapter.ts";
import type { Failure } from "../causal/trace.ts";
import { canonicalJson, digestOf } from "../core/canonical.ts";
import { check, digestOfModule, happens, type Incident, type Observation } from "./incident.ts";

// A small model, written here from nothing, of a race that was reported against WooCommerce:
// https://github.com/woocommerce/woocommerce/issues/70974. It is not WooCommerce and holds none of its code. What it takes from there
// is the order of three steps. guides/woocommerce-70974.md says what was reported there, what is modelled, and what is not shown.
const { adapter, app, config } = httpPostgres(join(import.meta.dirname, "../../fixtures/incidents/holds"));

const read = (seen: Observation) => stateOf(seen, config);
type Row = Readonly<Record<string, unknown>>;

/** What the SQL invariants found, and the one that matters counted a second time from the raw rows. Two judges that disagree are no judge. */
function judge(seen: Observation): Failure[] {
  const { tables, invariants } = read(seen);
  const paid = new Set(tables["orders"]!.filter(({ status }) => status === "paid").map(({ id }) => id));
  const sum = (rows: readonly Row[], column: string) => rows.reduce((total, row) => total + Number(row[column]), 0);
  const oversold = tables["stock"]!.flatMap(({ sku }) => {
    const found = sum(tables["order_lines"]!.filter((line) => line["sku"] === sku && paid.has(line["order_id"])), "quantity");
    return found > sum(tables["deliveries"]!.filter((delivery) => delivery["sku"] === sku), "units") ? [{ invariant: "no-oversell", subject: String(sku), found }] : [];
  });
  const inAnyOrder = (failures: readonly Failure[]) => failures.map(canonicalJson).sort().join();
  if (inAnyOrder(oversold) !== inAnyOrder(invariants.filter(({ invariant }) => invariant === "no-oversell"))) throw new Error("the query for no-oversell and a count of the raw rows disagree");
  return [...invariants];
}

const paidIn = (seen: Observation): unknown[] => read(seen).tables["orders"]!.filter(({ status }) => status === "paid").map(({ id }) => id);
const onHand = (seen: Observation) => Object.fromEntries(read(seen).tables["stock"]!.map(({ sku, on_hand: units }) => [String(sku), units]));

/** The books once all is done: who has paid, what lies in the warehouse, and that nobody was told anything else. */
function settled(seen: Observation, paid: readonly string[], stock: Readonly<Record<string, number>>, answers: Readonly<Record<string, number>>) {
  const last = Object.fromEntries(read(seen).answers.map(({ task, status }) => [task, status]));
  return [
    check("paid", [...paid].sort(), paidIn(seen)),
    check("on-hand", stock, onHand(seen)),
    check("answers", answers, Object.fromEntries(Object.keys(answers).map((order) => [order, last[`checkout ${order}`] ?? null]))),
    check("invariants", [], judge(seen)),
  ];
}

const submitted = (order: string, sku: string, quantity: number) => ["checkout.submitted", { order, sku, quantity }] as const;
const approved = (order: string) => ["card.approved", { order }] as const;
const settles = (order: string) => ["order.settles", { order }] as const;

const LOOK = `  const { rows: [stock] } = await session.query("SELECT on_hand FROM stock WHERE sku = $1 FOR UPDATE", [sku]);\n`;
const FREE = `  if (stock.on_hand - held.units < quantity) return false;\n`;
const KEEP = `  await session.query("INSERT INTO holds (order_id, sku, quantity) VALUES ($1, $2, $3)", [order, sku, quantity]);\n`;
const PAID = `WHERE id = $1 AND status = 'pending'", [order]);\n  return rowCount > 0;\n}\n\n/** Takes`;
const CANCELLED = `"UPDATE orders SET status = 'cancelled' WHERE id = $1 AND status = 'pending'", [order]);\n`;

export const holdsIncident: Incident = {
  id: "holds",
  title: "Synthetic shop on PostgreSQL: the last lamp is held for an order whose card is being checked",
  synthetic: true,
  adapter,
  app,
  oracleSha256: digestOf([digestOfModule(import.meta.filename), config.invariants]),
  // One rug is sold, from beginning to end. Then somebody wants the only lamp, and it is held while the bank is asked.
  warmUp: happens([submitted("H-200", "RUG", 1), approved("H-200"), settles("H-200"), submitted("H-201", "LAMP", 1)]),
  warm: (seen) => {
    const { tables, sessions, gates } = read(seen);
    return [
      check("request-under-way", [{ key: "order:H-201:card", task: "checkout H-201" }], seen.waiting),
      check("card-is-being-checked", [{ gate: "order:H-201:card", task: "checkout H-201", seen: { order: "H-201", status: "pending" } }], gates),
      check("the-last-one-is-held", [{ order_id: "H-201", sku: "LAMP", quantity: 1 }], tables["holds"]),
      // By PostgreSQL's own word. All that was begun is written, so no lock and no isolation level is of any help from here on.
      check("no-transaction-is-open", { "shop-1": "idle", "shop-2": "idle" }, Object.fromEntries(sessions.map(({ name, state }) => [name, state]))),
      check("on-hand", { DESK: 6, LAMP: 1, RUG: 1, SHELF: 4 }, onHand(seen)),
      check("invariants", [], judge(seen)),
    ];
  },
  judge,
  interventions: [
    {
      id: "settle-with-the-payment",
      title: "Take the units off the stock in the transaction that marks the order as paid",
      hypothesis: "The units are counted by nobody between two transactions. With one there is no between.",
      provenance: "fixture",
      edits: [{ find: PAID, replace: `WHERE id = $1 AND status = 'pending'", [order]);\n  if (rowCount > 0) await settle(session, order);\n  return rowCount > 0;\n}\n\n/** Takes` }],
    },
    {
      id: "count-paid-holds",
      title: "Count the holds of paid orders as well, until their units are off the stock",
      hypothesis: "A hold ends when its units leave the stock, and not when the customer pays.",
      provenance: "fixture",
      edits: [{ find: "AND o.status = 'pending'\"", replace: "AND o.status IN ('pending', 'paid')\"" }],
    },
    {
      id: "wait-a-little",
      title: "Wait 50 milliseconds before looking at the stock",
      hypothesis: "The gap lasts some thirty milliseconds. Whoever looks a little later looks when it is over.",
      provenance: "fixture",
      edits: [{ find: LOOK, replace: `  await session.query("SELECT pg_sleep(0.05)");\n${LOOK}` }],
    },
    {
      id: "take-at-checkout",
      title: "Take the units off the stock at the checkout, and hold nothing",
      hypothesis: "Without holds there is none that somebody could forget to count.",
      provenance: "fixture",
      edits: [
        { find: KEEP, replace: `  await session.query("UPDATE stock SET on_hand = on_hand - $2 WHERE sku = $1", [sku, quantity]);\n` },
        { find: FREE, replace: `  if (stock.on_hand < quantity) return false;\n` },
        { find: CANCELLED, replace: `${CANCELLED}  if (rowCount > 0) await session.query("UPDATE stock s SET on_hand = s.on_hand + l.quantity FROM order_lines l WHERE l.order_id = $1 AND l.sku = s.sku AND NOT EXISTS (SELECT 1 FROM holds h WHERE h.order_id = l.order_id)", [order]);\n` },
      ],
    },
    {
      id: "count-every-hold",
      title: "Count every hold there is, whatever became of its order",
      hypothesis: "The status of the order is what goes wrong, so it is better not to look at it at all.",
      provenance: "fixture",
      edits: [{ find: " AND o.status = 'pending'\"", replace: "\"" }],
    },
  ],
  // The lamp goes to the one it was held for. Three others wanted it too, and are told so.
  afterRepair: (seen) =>
    settled(seen, ["H-200", "H-201", "H-202"], { DESK: 4, LAMP: 0, RUG: 1, SHELF: 7 }, { "H-201": 201, "H-202": 201, "H-203": 409, "H-204": 409, "H-205": 409 }),
  ordinary: {
    // The held order goes through. The last rug is wanted, cancelled, and sold to somebody else. Two orders for shelves overlap, with enough for both.
    // Lamps are sold out, and then there is one again.
    events: happens([
      approved("H-201"), settles("H-201"),
      submitted("H-220", "RUG", 1), ["order.cancelled", { order: "H-220" }], approved("H-220"), submitted("H-221", "RUG", 1), approved("H-221"), settles("H-221"),
      submitted("H-222", "SHELF", 2), approved("H-222"), submitted("H-223", "SHELF", 1), approved("H-223"), settles("H-222"), settles("H-223"),
      submitted("H-224", "LAMP", 1), ["stock.delivered", { sku: "LAMP", units: 1 }], submitted("H-225", "LAMP", 1), approved("H-225"), settles("H-225"),
    ]),
    judge: (seen) =>
      settled(seen, ["H-200", "H-201", "H-221", "H-222", "H-223", "H-225"], { DESK: 6, LAMP: 0, RUG: 0, SHELF: 1 }, { "H-201": 201, "H-220": 409, "H-221": 201, "H-222": 201, "H-223": 201, "H-224": 409, "H-225": 201 }),
  },
  cleanRoom: {
    // The race on a shop that was just opened, by somebody who knows where the gap is. Two checkouts at the same moment do not show it.
    events: happens([submitted("H-230", "LAMP", 1), approved("H-230"), submitted("H-231", "LAMP", 1), approved("H-231"), settles("H-230"), settles("H-231")]),
    judge: (seen) => [check("one-paid", ["H-230"], paidIn(seen)), check("invariants", [], judge(seen))],
  },
};
