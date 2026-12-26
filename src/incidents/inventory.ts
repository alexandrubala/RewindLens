import type { Failure } from "../causal/trace.ts";
import { check, digestOfModule, happens, isRecord, readApp, type Incident, type Observation } from "./incident.ts";

/** Counted by hand, before anything was reserved. */
const UNITS: Readonly<Record<string, number>> = { CONSOLE: 1, CABLE: 20, STAND: 6 };

interface Books {
  readonly units: Record<string, number>;
  readonly reservations: { order: string; sku: string }[];
  readonly refused: { order: string; sku: string }[];
}

function books({ state }: Observation): Books {
  const database = isRecord(state) ? state["database"] : undefined;
  const isRow = (row: unknown) => isRecord(row) && typeof row["order"] === "string" && typeof row["sku"] === "string";
  const refused = isRecord(state) ? state["refused"] : undefined;
  if (
    !isRecord(database) || !isRecord(database["units"]) || !Object.values(database["units"]).every(Number.isInteger) ||
    !Array.isArray(database["reservations"]) || !database["reservations"].every(isRow) || !Array.isArray(refused) || !refused.every(isRow)
  ) {
    throw new Error("the warehouse's books do not have the expected shape");
  }
  return { units: database["units"] as Books["units"], reservations: database["reservations"], refused };
}

/** Written reservations against the units there were. What the cache believed does not matter. */
function judge(seen: Observation): Failure[] {
  const { units, reservations } = books(seen);
  const failures: Failure[] = [];
  for (const [sku, had] of Object.entries(UNITS)) {
    const written = reservations.filter((each) => each.sku === sku).length;
    if (written > had) failures.push({ invariant: "no-oversell", subject: sku, found: written });
    if ((units[sku] ?? NaN) !== had - written) failures.push({ invariant: "units-add-up", subject: sku, found: written });
  }
  for (const order of new Set(reservations.map((each) => each.order))) {
    const times = reservations.filter((each) => each.order === order).length;
    if (times > 1) failures.push({ invariant: "reserved-once", subject: order, found: times });
  }
  return failures;
}

function settled(seen: Observation, reserved: readonly string[], refused: readonly string[]) {
  const read = books(seen);
  const orders = (rows: { order: string }[]) => rows.map(({ order }) => order).sort();
  return [check("reserved", [...reserved].sort(), orders(read.reservations)), check("refused", [...refused].sort(), orders(read.refused)), check("invariants", [], judge(seen))];
}

const reserves = (order: string, sku: string) => ["channel.reserves", { order, sku }] as const;
const commits = ["database.commits"] as const;

export const inventoryIncident: Incident = {
  id: "inventory",
  title: "Synthetic warehouse: a cache refresh is under way while the last unit is on sale",
  synthetic: true,
  app: readApp("inventory"),
  oracleSha256: digestOfModule(import.meta.filename),
  // A refresh has read that one console is left, and is suspended before it writes that to the cache.
  warmUp: happens([reserves("R-01", "CABLE"), commits, ["page.viewed", { sku: "CONSOLE" }], ["cache.refresh-starts", { sku: "CONSOLE" }]]),
  warm: (seen) => {
    const state = seen.state as { cache?: Record<string, unknown>; refreshing?: unknown };
    return [
      check("console-in-cache", { available: 1 }, state.cache?.["CONSOLE"]),
      check("refresh-in-flight", { CONSOLE: true }, state.refreshing),
      check("suspended-refresh", [{ key: "refresh:CONSOLE", task: "refresh of CONSOLE" }], seen.waiting),
      check("earlier-reservation", ["R-01"], books(seen).reservations.map(({ order }) => order)),
    ];
  },
  judge,
  interventions: [
    {
      id: "check-units-on-write",
      title: "Let the database refuse a reservation it has no unit for",
      hypothesis: "However the cache came to be wrong, only the write can sell a unit twice.",
      provenance: "fixture",
      edits: [
        {
          find: "  await wait(\"database\");\n",
          replace:
            "  await wait(\"database\");\n" +
            "  if (state.database.units[sku] < 1) {\n" +
            "    state.refused.push({ order, sku });\n" +
            "    return note(`${order} is refused, the database has no ${sku} left`);\n" +
            "  }\n",
        },
      ],
    },
    {
      id: "drop-late-refresh",
      title: "Drop a refresh when a reservation was made since it read the database",
      hypothesis: "The refresh brings back a number from before the last unit was taken.",
      provenance: "fixture",
      edits: [
        {
          find: "  await wait(`refresh:${sku}`);\n  state.cache[sku] = { available };\n  delete state.refreshing[sku];\n",
          replace:
            "  const then = state.cache[sku]?.available;\n" +
            "  await wait(`refresh:${sku}`);\n" +
            "  delete state.refreshing[sku];\n" +
            "  if (state.cache[sku]?.available !== then) return note(`the refresh of ${sku} comes too late`);\n" +
            "  state.cache[sku] = { available };\n",
        },
      ],
    },
    {
      id: "refuse-while-refreshing",
      title: "Sell nothing whose cache entry is being refreshed",
      hypothesis: "Without reservations during a refresh, the refresh cannot undo one.",
      provenance: "fixture",
      edits: [
        {
          find: "  state.cache[sku] ??= { available: state.database.units[sku] };\n  if (state.cache[sku].available < 1) {\n",
          replace: "  state.cache[sku] ??= { available: state.database.units[sku] };\n  if (state.refreshing[sku] || state.cache[sku].available < 1) {\n",
        },
      ],
    },
  ],
  // R-11 and R-12 may be written by the same commit. Then the seed decides which of them gets the console.
  afterRepair: (seen) => {
    const { reservations } = books(seen);
    const [gets, goesWithout] = reservations.some(({ order }) => order === "R-11") ? ["R-11", "R-12"] : ["R-12", "R-11"];
    return settled(seen, ["R-01", "R-10", "R-13", gets!], [goesWithout!]);
  },
  ordinary: {
    // The one console goes to whoever asks first, refresh or not. Cables and stands are plenty.
    events: happens([reserves("R-20", "CONSOLE"), reserves("R-21", "CABLE"), reserves("R-22", "CABLE"), commits, reserves("R-23", "CONSOLE"), reserves("R-24", "STAND"), commits]),
    judge: (seen) => settled(seen, ["R-01", "R-20", "R-21", "R-22", "R-24"], ["R-23"]),
  },
  cleanRoom: {
    events: happens([
      ["page.viewed", { sku: "CONSOLE" }],
      ["cache.refresh-starts", { sku: "CONSOLE" }],
      reserves("R-30", "CONSOLE"),
      ["cache.refresh-arrives", { sku: "CONSOLE" }],
      reserves("R-31", "CONSOLE"),
      commits,
    ]),
    judge: (seen) => {
      // Both are written by the same commit, so either may be the one that gets it.
      const { reservations, refused } = books(seen);
      return [check("one-reserved", 1, reservations.length), check("one-refused", 1, refused.length), check("invariants", [], judge(seen))];
    },
  },
};
