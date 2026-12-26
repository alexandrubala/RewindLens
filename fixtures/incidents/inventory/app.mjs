// SYNTHETIC. Not a real warehouse, and it has a planted bug. See service.mjs for what `context` offers.
//
// Reservations go by a cache of what is available, and are written to the database with its next commit. The database is
// simulated here too. A refresh reads the database first and fills the cache when its answer has arrived.
export const initialState = () => ({
  cache: {},
  refreshing: {},
  database: { units: { CONSOLE: 1, CABLE: 20, STAND: 6 }, reservations: [] },
  refused: [],
});

export const observe = (state) => state;

async function reserve({ state, note }, wait, { order, sku }) {
  state.cache[sku] ??= { available: state.database.units[sku] };
  if (state.cache[sku].available < 1) {
    state.refused.push({ order, sku });
    return note(`${order} is refused, the cache has no ${sku} left`);
  }
  state.cache[sku].available -= 1;
  note(`${order} gets a ${sku}, the cache now has ${state.cache[sku].available}`);
  await wait("database");
  state.database.units[sku] -= 1;
  state.database.reservations.push({ order, sku });
  note(`${order} is written, the database now has ${state.database.units[sku]} ${sku}`);
}

async function refresh({ state, note }, wait, { sku }) {
  if (state.refreshing[sku]) return note(`${sku} is being refreshed already`);
  state.refreshing[sku] = true;
  const available = state.database.units[sku];
  note(`a refresh reads ${available} ${sku}`);
  await wait(`refresh:${sku}`);
  state.cache[sku] = { available };
  delete state.refreshing[sku];
  note(`the refresh sets the cache to ${available} ${sku}`);
}

export const actions = {
  "channel.reserves": (context, args) => context.task(`reservation ${args.order}`, (wait) => reserve(context, wait, args)),
  "cache.refresh-starts": (context, args) => context.task(`refresh of ${args.sku}`, (wait) => refresh(context, wait, args)),
  "cache.refresh-arrives": ({ wake }, { sku }) => wake(`refresh:${sku}`, "arrived"),
  // Writes all that is pending. It comes by the clock, so it may find nothing to write.
  "database.commits": ({ wake, note }) => note(`${wake("database", "committed", { idle: true })} reservations to write`),
  "page.viewed": ({ state, note }, { sku }) => {
    state.cache[sku] ??= { available: state.database.units[sku] };
    note(`the page shows ${state.cache[sku].available} ${sku}`);
  },
  "price.changes": ({ note }, { sku }) => note(`${sku} has a new price`),
  "worker.beats": ({ note }) => note("alive"),
};
