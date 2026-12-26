// SYNTHETIC. Not a real shop, gateway or customer, and it has a planted bug. See service.mjs for what `context` offers.
//
// The gateway is simulated here too. It takes the money as soon as it is asked, and its answer comes later, or never. It
// never takes money twice for the same reference.
const PRICE = { LAMP: 4200, MUG: 1200, TEAPOT: 3000 };

export const initialState = () => ({
  stock: { LAMP: 5, MUG: 10, TEAPOT: 10 },
  orders: {},
  attempts: {},
  inFlight: {},
  gateway: { charges: [] },
});

export const observe = (state) => state;

async function checkout({ state, note }, wait, { order, customer, sku }) {
  if (state.orders[order]?.status === "paid") return note(`${order} is paid already`);
  // Keeps a second click from paying twice, for as long as the first checkout is under way.
  if (state.inFlight[order]) return note(`${order} is being paid already`);
  state.inFlight[order] = true;
  try {
    if (state.orders[order] === undefined) {
      if (state.stock[sku] < 1) return note(`${order} is refused, no ${sku} left`);
      state.stock[sku] -= 1;
      state.orders[order] = { customer, sku, amount: PRICE[sku], status: "placed" };
      state.attempts[order] = [];
    }
    note(`${order} asks for a risk check`);
    await wait(`risk:${order}`);
    const attempts = state.attempts[order];
    const reference = `${order}#${attempts.length + 1}`;
    const attempt = { reference, outcome: "sent" };
    attempts.push(attempt);
    charge({ state, note }, { reference, order, customer, amount: state.orders[order].amount });
    if ((await wait(`payment:${order}`)) === "timeout") {
      attempt.outcome = "unknown";
      return note(`${order} got no answer about ${reference} and can be tried again`);
    }
    attempt.outcome = "captured";
    state.orders[order].status = "paid";
    note(`${order} is paid by ${reference}`);
  } finally {
    delete state.inFlight[order];
  }
}

function charge({ state, note }, { reference, order, customer, amount }) {
  if (state.gateway.charges.some((taken) => taken.reference === reference)) return note(`the gateway knows ${reference} and takes nothing`);
  state.gateway.charges.push({ reference, order, customer, amount });
  note(`the gateway takes ${amount} for ${reference}`);
}

export const actions = {
  "customer.submits": (context, args) => context.task(`checkout of ${args.order} by ${args.customer}`, (wait) => checkout(context, wait, args)),
  "risk.approves": ({ wake }, { order }) => wake(`risk:${order}`, "approved"),
  "gateway.answers": ({ wake }, { order }) => wake(`payment:${order}`, "captured"),
  "payment.times-out": ({ wake }, { order }) => wake(`payment:${order}`, "timeout"),
  // The gateway's own message about a charge it took. It may come late, and more than once.
  "gateway.notifies": ({ state, refuse, note }, { reference }) => {
    const taken = state.gateway.charges.find((each) => each.reference === reference);
    if (taken === undefined) refuse(`the gateway never took ${reference}`);
    const order = state.orders[taken.order];
    note(order.status === "paid" ? `${taken.order} was paid already` : `${taken.order} is paid, says the gateway`);
    order.status = "paid";
  },
  "catalog.viewed": ({ note }, { customer }) => note(`${customer} looks around`),
  "health.checked": ({ note }) => note("healthy"),
  "stock.reported": ({ state, note }) => note(`${Object.values(state.stock).reduce((sum, each) => sum + each, 0)} items in stock`),
};
