// SYNTHETIC FIXTURE with a planted bug. Not a real shop, gateway or customer.
//
// `gateway.charge` is idempotent by `reference`: the same reference never takes money twice, and a declined reference
// stays declined. It throws `{ code: "declined" }`, or `{ code: "no-response" }` when the answer was lost, in which case
// the money may or may not have been taken. `gateway.charges()` lists the charges taken so far.

export function checkout({ store, gateway }, request) {
  const { key, customer, sku, quantity } = request;

  const existing = store.orders.find((order) => order.key === key);
  if (existing) return { status: "confirmed", order: existing.id };

  // An attempt whose outcome is unknown may have taken the money and still holds its stock. Resume it under the same
  // reference; only a known outcome allows a new attempt.
  const previous = store.attempts[key];
  const resuming = previous?.outcome === "unknown";
  if (!resuming) {
    if ((store.stock[sku] ?? 0) < quantity) return { status: "rejected", reason: "out-of-stock" };
    store.stock[sku] -= quantity;
  }

  const number = resuming ? previous.number : (previous?.number ?? 0) + 1;
  store.attempts[key] = { number, outcome: "started" };
  const amount = store.catalog[sku].price * quantity;

  try {
    gateway.charge({ reference: `${key}#${number}`, customer, amount });
  } catch (error) {
    if (error.code === "declined") {
      store.attempts[key].outcome = "declined";
      store.stock[sku] += quantity;
      return { status: "rejected", reason: "declined" };
    }
    if (error.code !== "no-response") throw error;
    store.attempts[key].outcome = "unknown";
    return { status: "pending", reason: "payment-outcome-unknown" };
  }

  store.attempts[key].outcome = "captured";
  const id = `order-${store.orders.length + 1}`;
  store.orders.push({ id, key, customer, sku, quantity, amount });
  return { status: "confirmed", order: id };
}
