// SYNTHETIC. Not a real bank or payouts service, and it has a planted bug. See service.mjs for what `context` offers.
//
// The service keeps its balances in memory. When it starts, it reads its journal from the first entry on, checks the hash
// chain and applies every entry, as event-sourced services do. How long that takes depends on the length of the journal
// and on nothing else: there is no waiting in it. The entries are synthetic and written here as they are read.
import { createHash } from "node:crypto";

export const initialState = () => ({
  journal: { entries: 0, head: "" },
  balances: {},
  /** The last amounts of each account, sorted, for its usual size of payment. */
  usual: {},
  deposits: [],
  payouts: [],
});

/** The usual amounts are an index over the journal, so the books are complete without them. */
export const observe = ({ usual: _usual, ...books }) => books;

const KEPT = 64;

/** One line of the journal, by its number: a 32-bit mix of it picks account and amount. */
function line(number) {
  let mixed = Math.imul(number ^ (number >>> 16), 0x45d9f3b);
  mixed = Math.imul(mixed ^ (mixed >>> 16), 0x45d9f3b);
  mixed = (mixed ^ (mixed >>> 16)) >>> 0;
  return JSON.stringify({ number, account: `A-${String(mixed % 64).padStart(2, "0")}`, amount: 100 + ((mixed >>> 6) % 90_000) });
}

function readJournal({ state, note }, { entries }) {
  let { head } = state.journal;
  for (let number = state.journal.entries + 1; number <= entries; number++) {
    const text = line(number);
    head = createHash("sha256").update(head).update(text).digest("hex");
    const { account, amount } = JSON.parse(text);
    state.balances[account] = (state.balances[account] ?? 0) + amount;
    const usual = (state.usual[account] ??= { order: [], sorted: [] });
    if (usual.order.length === KEPT) usual.sorted.splice(place(usual.sorted, usual.order.shift()), 1);
    usual.order.push(amount);
    usual.sorted.splice(place(usual.sorted, amount), 0, amount);
  }
  state.journal = { entries, head };
  note(`the journal has ${entries} entries`);
}

function place(sorted, amount) {
  let low = 0;
  for (let high = sorted.length; low < high; ) {
    const middle = (low + high) >>> 1;
    if (sorted[middle] < amount) low = middle + 1;
    else high = middle;
  }
  return low;
}

async function pay({ state, note }, wait, { payout, account, amount }) {
  const available = state.balances[account] ?? 0;
  if (available < amount) {
    state.payouts.push({ payout, account, amount, status: "refused" });
    return note(`${payout} is refused, ${account} has ${available}`);
  }
  const record = { payout, account, amount, status: "pending" };
  state.payouts.push(record);
  note(`${payout} of ${amount} passes, ${account} has ${available}`);
  await wait(`bank:${payout}`);
  record.status = "paid";
  state.balances[account] -= amount;
  note(`${payout} is paid, ${account} has ${state.balances[account]} left`);
}

export const actions = {
  "journal.is-read": readJournal,
  "deposit.arrives": ({ state, note }, { deposit, account, amount }) => {
    state.deposits.push({ deposit, account, amount });
    state.balances[account] = (state.balances[account] ?? 0) + amount;
    note(`${account} has ${state.balances[account]}`);
  },
  "payout.requested": (context, args) => context.task(`payout ${args.payout}`, (wait) => pay(context, wait, args)),
  "bank.confirms": ({ wake }, { payout }) => wake(`bank:${payout}`, "confirmed"),
  "statement.viewed": ({ state, note }, { account }) => note(`the statement of ${account} shows ${state.balances[account] ?? 0}`),
  "rates.refresh": ({ note }) => note("new rates"),
  "worker.beats": ({ note }) => note("alive"),
};
