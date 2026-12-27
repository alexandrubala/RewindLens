// What the shop of the incident `holds` does with an order, worked out a second time: from its rules in words, without its code, its
// database, the search or the oracle. So what the witness has to be is known before anything is diagnosed, and every replay on a real
// PostgreSQL can be held against an answer that comes from somewhere else.
import type { TraceEvent } from "../../src/causal/trace.ts";

type Verdict = "reproduces" | "clean" | "invalid";
interface Order { sku: string; quantity: number; at: "card" | "paid" | "done" }

/** From the captured moment on: H-201 has the only lamp held and waits for the bank. The first event that cannot happen ends it. */
export function byHand(events: readonly Pick<TraceEvent, "action" | "args">[]): Verdict {
  const lying: Record<string, number> = { DESK: 6, LAMP: 1, RUG: 1, SHELF: 4 };
  const delivered = { ...lying };
  const orders = new Map<string, Order>([["H-201", { sku: "LAMP", quantity: 1, at: "card" }]]);
  for (const { action, args } of events) {
    const [name, sku, units] = [String(args["order"]), String(args["sku"]), Number(args["quantity"] ?? args["units"])];
    const order = orders.get(name);
    if (action === "stock.delivered") {
      lying[sku]! += units;
      delivered[sku]! += units;
    } else if (action === "checkout.submitted") {
      // The mistake, in words: only what waits for the bank is counted as promised.
      const promised = [...orders.values()].filter((each) => each.sku === sku && each.at === "card").reduce((sum, { quantity }) => sum + quantity, 0);
      if (lying[sku]! - promised >= units) orders.set(name, { sku, quantity: units, at: "card" });
    } else if (action === "card.approved") {
      if (order?.at !== "card") return "invalid";
      order.at = "paid";
    } else if (action === "order.settles") {
      if (order?.at !== "paid") return "invalid";
      order.at = "done";
      lying[order.sku]! -= order.quantity;
    }
  }
  const sold = [...orders.values()].filter(({ sku, at }) => sku === "LAMP" && at !== "card").reduce((sum, { quantity }) => sum + quantity, 0);
  return sold > delivered["LAMP"]! ? "reproduces" : "clean";
}

/** Every selection of these events that has with each event what that depends on, by counting through all of them. */
export function selectionsOf(events: readonly TraceEvent[]): TraceEvent[][] {
  return Array.from({ length: 2 ** events.length }, (_, mask) => events.filter((_event, index) => mask & (1 << index))).filter((chosen) => {
    const ids = new Set(chosen.map(({ id }) => id));
    return chosen.every(({ deps }) => deps.every((id) => ids.has(id)));
  });
}
