import type { Failure } from "../causal/trace.ts";
import { check, digestOfModule, happens, isRecord, readApp, type Incident, type Observation } from "./incident.ts";

/** Counted by hand, before anything was sold. */
const STOCK: Readonly<Record<string, number>> = { LAMP: 5, MUG: 10, TEAPOT: 10 };

interface Books {
  readonly stock: Record<string, number>;
  readonly orders: Record<string, { customer: string; sku: string; amount: number; status: string }>;
  readonly charges: { reference: string; order: string; customer: string; amount: number }[];
}

function books({ state }: Observation): Books {
  const gateway = isRecord(state) ? state["gateway"] : undefined;
  if (!isRecord(state) || !isRecord(state["stock"]) || !isRecord(state["orders"]) || !isRecord(gateway) || !Array.isArray(gateway["charges"])) {
    throw new Error("the shop's books do not have the expected shape");
  }
  const { stock, orders } = state as unknown as Books;
  const charges = gateway["charges"] as Books["charges"];
  const whole =
    Object.values(stock).every(Number.isInteger) &&
    Object.values(orders).every((order) => isRecord(order) && typeof order.sku === "string" && Number.isInteger(order.amount) && typeof order.status === "string") &&
    charges.every((charge) => isRecord(charge) && typeof charge.order === "string" && Number.isInteger(charge.amount));
  if (!whole) throw new Error("the shop's books do not have the expected shape");
  return { stock, orders, charges };
}

/** The gateway's own list of charges decides, and not what the shop believes of its orders. */
function judge(seen: Observation): Failure[] {
  const { stock, orders, charges } = books(seen);
  const failures: Failure[] = [];
  for (const [id, order] of Object.entries(orders)) {
    const taken = charges.filter((charge) => charge.order === id);
    if (taken.length > 1) failures.push({ invariant: "one-charge-per-order", subject: id, found: taken.length });
    if (order.status === "paid" && taken.length === 0) failures.push({ invariant: "paid-means-charged", subject: id, found: 0 });
    for (const charge of taken) if (charge.amount !== order.amount) failures.push({ invariant: "charged-the-price", subject: id, found: charge.amount });
  }
  for (const charge of charges) if (orders[charge.order] === undefined) failures.push({ invariant: "charge-has-an-order", subject: charge.reference, found: charge.amount });
  for (const [sku, units] of Object.entries(STOCK)) {
    const accounted = (stock[sku] ?? 0) + Object.values(orders).filter((order) => order.sku === sku).length;
    if (accounted !== units) failures.push({ invariant: "stock-adds-up", subject: sku, found: accounted });
  }
  return failures;
}

/** Per order: its status and what was taken for it in all, in cents. */
function settled(seen: Observation, expected: Record<string, [status: string, cents: number]>, stock: Record<string, number>) {
  const read = books(seen);
  const actual = Object.fromEntries(
    Object.entries(read.orders).map(([id, { status }]) => [id, [status, read.charges.filter(({ order }) => order === id).reduce((sum, { amount }) => sum + amount, 0)]]),
  );
  return [check("orders-and-cents", expected, actual), check("stock", stock, read.stock), check("invariants", [], judge(seen))];
}

const buys = (order: string, customer: string, sku: string) => ["customer.submits", { order, customer, sku }] as const;
const approves = (order: string) => ["risk.approves", { order }] as const;
const answers = (order: string) => ["gateway.answers", { order }] as const;

const SAME_ATTEMPT = "    const reference = `${order}#${attempts.length + 1}`;\n";
const AFTER_RISK = "    await wait(`risk:${order}`);\n";

export const checkoutIncident: Incident = {
  id: "checkout",
  title: "Synthetic checkout: a payment is taken and its answer is late",
  synthetic: true,
  app: readApp("checkout"),
  oracleSha256: digestOfModule(import.meta.filename),
  // Customer B is done. Customer A's money has been taken, and A's checkout is suspended, waiting to hear so.
  warmUp: happens([buys("O-0900", "customer-b", "MUG"), approves("O-0900"), answers("O-0900"), buys("O-1001", "customer-a", "LAMP"), approves("O-1001")]),
  warm: (seen) => {
    const { orders, charges } = books(seen);
    const state = seen.state as { inFlight?: unknown; attempts?: Record<string, unknown> };
    return [
      check("money-taken", 1, charges.filter(({ order }) => order === "O-1001").length),
      check("order-not-paid-yet", "placed", orders["O-1001"]?.status),
      check("payment-in-flight", { "O-1001": true }, state.inFlight),
      check("attempt-without-answer", [{ reference: "O-1001#1", outcome: "sent" }], state.attempts?.["O-1001"]),
      check("suspended-checkout", [{ key: "payment:O-1001", task: "checkout of O-1001 by customer-a" }], seen.waiting),
    ];
  },
  judge,
  interventions: [
    {
      id: "reuse-unknown-reference",
      title: "Ask again under the same reference when an outcome is unknown",
      hypothesis: "The second charge is possible only because the retry gives the gateway a reference it has never seen.",
      provenance: "fixture",
      edits: [
        {
          find: SAME_ATTEMPT,
          replace:
            "    const last = attempts.at(-1);\n" +
            "    // It may have taken the money. Under its own reference the gateway can tell.\n" +
            "    const reference = last?.outcome === \"unknown\" ? last.reference : `${order}#${attempts.length + 1}`;\n",
        },
      ],
    },
    {
      id: "look-again-before-charging",
      title: "Check once more that the order is unpaid, right before charging",
      hypothesis: "The gateway's notice had arrived before the second charge, and the checkout did not look.",
      provenance: "fixture",
      edits: [{ find: AFTER_RISK, replace: `${AFTER_RISK}    if (state.orders[order].status === "paid") return note(\`\${order} was paid meanwhile\`);\n` }],
    },
    {
      id: "one-reference-per-order",
      title: "Drop the attempt number, so that an order has one reference for good",
      hypothesis: "With a single reference per order the gateway cannot charge it twice.",
      provenance: "fixture",
      edits: [{ find: SAME_ATTEMPT, replace: "    const reference = order;\n" }],
    },
    {
      id: "one-charge-per-customer-and-price",
      title: "Never charge a customer the same amount twice",
      hypothesis: "A second charge of the same amount to the same customer is a double charge.",
      provenance: "fixture",
      edits: [
        {
          find: "    await wait(`risk:${order}`);\n",
          replace:
            "    await wait(`risk:${order}`);\n" +
            "    const { amount } = state.orders[order];\n" +
            "    if (state.gateway.charges.some((each) => each.customer === customer && each.amount === amount)) return note(`${order} looks like a double charge`);\n",
        },
      ],
    },
  ],
  afterRepair: (seen) =>
    settled(seen, { "O-0900": ["paid", 1200], "O-1001": ["paid", 4200], "O-1002": ["paid", 1200] }, { LAMP: 4, MUG: 8, TEAPOT: 10 }),
  ordinary: {
    // The late answer comes after all, A buys a second lamp just like the first, a paid order is sent again, D is new.
    events: happens([
      answers("O-1001"),
      buys("O-1003", "customer-a", "LAMP"),
      approves("O-1003"),
      answers("O-1003"),
      buys("O-1001", "customer-a", "LAMP"),
      buys("O-1004", "customer-d", "TEAPOT"),
      approves("O-1004"),
      answers("O-1004"),
    ]),
    judge: (seen) =>
      settled(
        seen,
        { "O-0900": ["paid", 1200], "O-1001": ["paid", 4200], "O-1003": ["paid", 4200], "O-1004": ["paid", 3000] },
        { LAMP: 3, MUG: 9, TEAPOT: 9 },
      ),
  },
  cleanRoom: {
    events: happens([
      buys("O-2001", "customer-e", "TEAPOT"),
      approves("O-2001"),
      ["payment.times-out", { order: "O-2001" }],
      buys("O-2001", "customer-e", "TEAPOT"),
      approves("O-2001"),
      answers("O-2001"),
    ]),
    judge: (seen) => settled(seen, { "O-2001": ["paid", 3000] }, { LAMP: 5, MUG: 10, TEAPOT: 9 }),
  },
};
