// TEST ONLY, with a planted bug. No row is ever written twice here, so there is nothing a guarded UPDATE could guard: two
// redemptions each see enough of the budget left, and each adds a row of its own (write skew).
exports.begin = "BEGIN";

exports.spend = async (session, { voucher, campaign, amount }) => {
  await session.query("INSERT INTO redemptions VALUES ($1, $2, $3)", [voucher, campaign, amount]);
  return true;
};
