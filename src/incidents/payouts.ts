import { sha256 } from "../core/canonical.ts";
import type { Failure } from "../causal/trace.ts";
import { check, digestOfModule, happens, isRecord, readApp, type Incident, type Observation } from "./incident.ts";

interface Books {
  readonly journal: { readonly entries: number; readonly head: string };
  readonly balances: Readonly<Record<string, number>>;
  readonly deposits: readonly { readonly deposit: string; readonly account: string; readonly amount: number }[];
  readonly payouts: readonly { readonly payout: string; readonly account: string; readonly amount: number; readonly status: string }[];
}

function books({ state }: Observation): Books {
  const isRow = (id: string) => (row: unknown) => isRecord(row) && typeof row[id] === "string" && typeof row["account"] === "string" && Number.isInteger(row["amount"]);
  if (
    !isRecord(state) || !isRecord(state["journal"]) || !Number.isInteger(state["journal"]["entries"]) || typeof state["journal"]["head"] !== "string" ||
    !isRecord(state["balances"]) || !Object.values(state["balances"]).every(Number.isInteger) ||
    !Array.isArray(state["deposits"]) || !state["deposits"].every(isRow("deposit")) ||
    !Array.isArray(state["payouts"]) || !state["payouts"].every((row) => isRow("payout")(row) && typeof row.status === "string")
  ) {
    throw new Error("the payouts service's books do not have the expected shape");
  }
  return state as unknown as Books;
}

const sum = (rows: readonly { readonly amount: number }[]) => rows.reduce((total, { amount }) => total + amount, 0);

/** Deposits against what was paid out. What the service believed to be available does not matter. */
function judge(seen: Observation): Failure[] {
  const { balances, deposits, payouts } = books(seen);
  const failures: Failure[] = [];
  const paid = payouts.filter(({ status }) => status === "paid");
  for (const account of [...new Set([...deposits, ...payouts].map((row) => row.account))].sort()) {
    const left = sum(deposits.filter((row) => row.account === account)) - sum(paid.filter((row) => row.account === account));
    if (left < 0) failures.push({ invariant: "no-overdraft", subject: account, found: -left });
    if ((balances[account] ?? 0) !== left) failures.push({ invariant: "books-balance", subject: account, found: balances[account] ?? 0 });
  }
  for (const payout of new Set(paid.map((row) => row.payout))) {
    const times = paid.filter((row) => row.payout === payout).length;
    if (times > 1) failures.push({ invariant: "paid-once", subject: payout, found: times });
  }
  return failures;
}

const journals = new Map<number, { head: string; balances: Record<string, number> }>();

/** What a journal of this length comes to, worked out here a second time. Nobody gets this head without reading it all. */
function journalOf(entries: number): { head: string; balances: Record<string, number> } {
  const known = journals.get(entries);
  if (known !== undefined) return known;
  const balances: Record<string, number> = {};
  let head = "";
  for (let number = 1; number <= entries; number++) {
    let mixed = Math.imul(number ^ (number >>> 16), 73244475);
    mixed = Math.imul(mixed ^ (mixed >>> 16), 73244475);
    mixed = (mixed ^ (mixed >>> 16)) >>> 0;
    const account = `A-${mixed % 64 < 10 ? "0" : ""}${mixed % 64}`;
    const amount = 100 + (Math.floor(mixed / 64) % 90_000);
    head = sha256(`${head}{"number":${number},"account":"${account}","amount":${amount}}`);
    balances[account] = (balances[account] ?? 0) + amount;
  }
  journals.set(entries, { head, balances });
  return { head, balances };
}

function settled(seen: Observation, paid: readonly string[], refused: readonly string[], left: Readonly<Record<string, number>>) {
  const { payouts, balances } = books(seen);
  const withStatus = (status: string) => payouts.filter((row) => row.status === status).map(({ payout }) => payout).sort();
  return [
    check("paid", [...paid].sort(), withStatus("paid")),
    check("refused", [...refused].sort(), withStatus("refused")),
    check("balances", left, Object.fromEntries(Object.keys(left).map((account) => [account, balances[account] ?? null]))),
    check("invariants", [], judge(seen)),
  ];
}

const arrives = (deposit: string, account: string, amount: number) => ["deposit.arrives", { deposit, account, amount }] as const;
const requested = (payout: string, account: string, amount: number) => ["payout.requested", { payout, account, amount }] as const;
const confirms = (payout: string) => ["bank.confirms", { payout }] as const;

const PASSES = "  const available = state.balances[account] ?? 0;\n";

/** The same incident after a journal of any length. Only the time it takes to get there depends on the length. */
function after(entries: number): Incident {
  return {
    id: "payouts",
    title: "Synthetic payouts service: a payout has passed its check and waits for the bank while another is requested",
    synthetic: true,
    app: readApp("payouts"),
    oracleSha256: digestOfModule(import.meta.filename),
    workload: { size: entries, unit: "journal entries", most: 5_000_000, at: after },
    warmUp: happens([["journal.is-read", { entries }], arrives("D-01", "SELLER-7", 100_000), requested("P-01", "SELLER-7", 70_000)]),
    warm: (seen) => {
      const { journal, balances, payouts } = books(seen);
      const expected = journalOf(entries);
      return [
        check("journal-read", { entries, head: expected.head }, journal),
        check("balances", { ...expected.balances, "SELLER-7": 100_000 }, balances),
        check("payout-pending", [{ payout: "P-01", account: "SELLER-7", amount: 70_000, status: "pending" }], payouts),
        check("suspended-payout", [{ key: "bank:P-01", task: "payout P-01" }], seen.waiting),
      ];
    },
    judge,
    interventions: [
      {
        id: "count-pending-payouts",
        title: "Take pending payouts off what is available",
        hypothesis: "The check goes by the balance, and a payout leaves the balance only once the bank has confirmed it.",
        provenance: "fixture",
        edits: [
          {
            find: PASSES,
            replace:
              "  const pending = state.payouts.filter((each) => each.account === account && each.status === \"pending\");\n" +
              "  const available = (state.balances[account] ?? 0) - pending.reduce((total, each) => total + each.amount, 0);\n",
          },
        ],
      },
      {
        id: "hold-on-request",
        title: "Hold the amount of a payout from its request on",
        hypothesis: "An amount that is held cannot be promised a second time.",
        provenance: "fixture",
        edits: [
          { find: PASSES, replace: "  state.held ??= {};\n  const available = (state.balances[account] ?? 0) - (state.held[account] ?? 0);\n" },
          { find: "  await wait(`bank:${payout}`);\n", replace: "  state.held[account] = (state.held[account] ?? 0) + amount;\n  await wait(`bank:${payout}`);\n  state.held[account] -= amount;\n" },
        ],
      },
      {
        id: "one-payout-at-a-time",
        title: "Refuse a payout while another of the account is pending",
        hypothesis: "Two payouts can only overdraw an account together when both are under way.",
        provenance: "fixture",
        edits: [{ find: "  if (available < amount) {\n", replace: "  if (available < amount || state.payouts.some((each) => each.account === account && each.status === \"pending\")) {\n" }],
      },
    ],
    afterRepair: (seen) => settled(seen, ["P-01", "P-02"], ["P-03"], { "SELLER-7": 30_000, "SELLER-9": 25_000 }),
    ordinary: {
      // A second payout that the account can well afford, and one of another account that it cannot.
      events: happens([
        requested("P-20", "SELLER-7", 20_000), arrives("D-21", "SELLER-8", 5000), requested("P-21", "SELLER-8", 5000),
        confirms("P-01"), confirms("P-20"), confirms("P-21"), requested("P-22", "SELLER-8", 100),
      ]),
      judge: (seen) => settled(seen, ["P-01", "P-20", "P-21"], ["P-22"], { "SELLER-7": 10_000, "SELLER-8": 0 }),
    },
    cleanRoom: {
      events: happens([arrives("D-30", "SELLER-3", 100_000), requested("P-30", "SELLER-3", 70_000), requested("P-31", "SELLER-3", 60_000), confirms("P-30"), confirms("P-31")]),
      judge: (seen) => settled(seen, ["P-30"], ["P-31"], { "SELLER-3": 30_000 }),
    },
  };
}

export const payoutsIncident: Incident = after(20_000);
