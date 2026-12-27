// SYNTHETIC. The shop's own rules for the units of an order, and they have a planted bug. This is the file that repairs change.
//
// `server.mjs` calls each of these functions in a transaction of its own, one after the other. Each of them is right by itself:
// it locks what it has to, and writes all of it or nothing. It looks each of them up when it gets there, so new code reaches a
// checkout that is under way, from its next step on.

/** Promises the units to a new order, when enough of them are free. */
export async function hold(session, order, sku, quantity) {
  // From here on, nobody else looks at this row or changes it until this is written. Two customers at the very same moment are kept apart.
  const { rows: [stock] } = await session.query("SELECT on_hand FROM stock WHERE sku = $1 FOR UPDATE", [sku]);
  if (stock === undefined) return false;
  // BUG: a hold counts only as long as its order is pending. Once that is paid, and until its units are off the stock, nobody counts them.
  const { rows: [held] } = await session.query("SELECT coalesce(sum(h.quantity), 0)::int AS units FROM holds h JOIN orders o ON o.id = h.order_id WHERE h.sku = $1 AND o.status = 'pending'", [sku]);
  if (stock.on_hand - held.units < quantity) return false;
  await session.query("INSERT INTO orders (id, status) VALUES ($1, 'pending')", [order]);
  await session.query("INSERT INTO order_lines (order_id, sku, quantity) VALUES ($1, $2, $3)", [order, sku, quantity]);
  await session.query("INSERT INTO holds (order_id, sku, quantity) VALUES ($1, $2, $3)", [order, sku, quantity]);
  return true;
}

/** The card is good. False when the customer has cancelled meanwhile. */
export async function pay(session, order) {
  const { rowCount } = await session.query("UPDATE orders SET status = 'paid' WHERE id = $1 AND status = 'pending'", [order]);
  return rowCount > 0;
}

/** Takes what is held for the order off the stock, and lets go of the hold. */
export async function settle(session, order) {
  const { rows } = await session.query("DELETE FROM holds WHERE order_id = $1 RETURNING sku, quantity", [order]);
  for (const { sku, quantity } of rows) await session.query("UPDATE stock SET on_hand = on_hand - $2 WHERE sku = $1", [sku, quantity]);
}

/** Whoever cancels before the card is checked gets no goods. The hold stays where it is, and does not count any more. */
export async function cancel(session, order) {
  const { rowCount } = await session.query("UPDATE orders SET status = 'cancelled' WHERE id = $1 AND status = 'pending'", [order]);
  return rowCount > 0;
}
