// SYNTHETIC. The shop's own rules for an order, and it has a planted bug. This is the file that repairs change.
//
// `server.mjs` calls these functions inside one transaction for each order. It looks each of them up when it gets there,
// so new code reaches a request that is under way, from its next step on.

export const begin = "BEGIN";

/** How many are left of everything that is ordered. */
export async function readStock(session, lines) {
  const { rows } = await session.query("SELECT sku, available FROM stock WHERE sku = ANY ($1) ORDER BY sku", [lines.map(({ sku }) => sku)]);
  return Object.fromEntries(rows.map(({ sku, available }) => [sku, available]));
}

/** Takes the units off the stock and reserves them. Gives back what there is none left of. The order is dropped then. */
export async function reserve(session, order, lines, seen) {
  const soldOut = [];
  for (const { sku, quantity } of lines) {
    // BUG: this writes back a number that was worked out from an earlier read. Whatever was committed since is undone.
    await session.query("UPDATE stock SET available = $2 WHERE sku = $1", [sku, seen[sku] - quantity]);
    await session.query("INSERT INTO reservations (order_id, sku, quantity) VALUES ($1, $2, $3)", [order, sku, quantity]);
  }
  return soldOut;
}
