// TEST ONLY. The incident for the service beside it. Nothing in src/ knows of it.
import { httpPostgres, stateOf } from "../../../src/adapters/http-postgres/adapter.ts";
import type { Trace } from "../../../src/causal/trace.ts";
import { check, digestOfModule, happens, type Incident, type Observation } from "../../../src/incidents/incident.ts";

const { adapter, app, config } = httpPostgres(import.meta.dirname);
const read = (seen: Observation) => stateOf(seen, config);
const judge = (seen: Observation) => [...read(seen).invariants];

const settled = (redeemed: string[], answers: Record<string, number>) => (seen: Observation) => {
  const given = Object.fromEntries(read(seen).answers.map(({ task, status }) => [task, status]));
  return [
    check("redeemed", redeemed, read(seen).tables["redemptions"]!.map(({ voucher }) => voucher).sort()),
    check("answers", answers, Object.fromEntries(Object.keys(answers).map((voucher) => [voucher, given[`voucher ${voucher}`] ?? null]))),
    check("invariants", [], judge(seen)),
  ];
};
const redeemed = (voucher: string, campaign: string, amount: number) => ["voucher.redeemed", { voucher, campaign, amount }] as const;
const goesOn = (voucher: string) => ["voucher.goes-on", { voucher }] as const;

const SPEND = "exports.spend = async (session, { voucher, campaign, amount }) => {\n";
const RECHECK = `  await session.query("SELECT 1 FROM campaigns WHERE id = $1 FOR UPDATE", [campaign]);
  const { rows: [{ spent, budget }] } = await session.query("SELECT budget, (SELECT coalesce(sum(amount), 0) FROM redemptions WHERE campaign = c.id)::int AS spent FROM campaigns c WHERE id = $1", [campaign]);
  if (spent + amount > budget) return false;
`;

export const vouchersIncident: Incident = {
  id: "vouchers",
  title: "Synthetic campaign: a voucher has seen that the budget is enough and is not redeemed yet",
  synthetic: true,
  adapter,
  app,
  oracleSha256: digestOfModule(import.meta.filename),
  warmUp: happens([redeemed("V-1", "spring", 60)]),
  warm: (seen) => [
    check("held", [{ gate: "budget-read:V-1", task: "voucher V-1", seen: { left: 100 } }], read(seen).gates),
    check("sessions", ["idle in transaction", "idle", "idle"], read(seen).sessions.map(({ state }) => state)),
  ],
  judge,
  interventions: [
    { id: "recheck-under-lock", title: "Lock the campaign and look at the budget again before spending", hypothesis: "What was read is old by the time it is spent.", provenance: "fixture", edits: [{ find: SPEND, replace: SPEND + RECHECK }] },
    { id: "serializable", title: "Begin every redemption SERIALIZABLE", hypothesis: "PostgreSQL finds write skew itself.", provenance: "fixture", edits: [{ find: '"BEGIN"', replace: '"BEGIN ISOLATION LEVEL SERIALIZABLE"' }] },
  ],
  afterRepair: settled(["V-2", "V-3"], { "V-1": 402, "V-2": 201, "V-3": 201 }),
  ordinary: { events: happens([goesOn("V-1"), redeemed("V-4", "spring", 40), goesOn("V-4"), redeemed("V-5", "spring", 1)]), judge: settled(["V-1", "V-4"], { "V-1": 201, "V-4": 201, "V-5": 402 }) },
  cleanRoom: { events: happens([redeemed("V-6", "spring", 60), redeemed("V-7", "spring", 60), goesOn("V-6"), goesOn("V-7")]), judge: (seen) => [check("one", ["V-6"], read(seen).tables["redemptions"]!.map(({ voucher }) => voucher)), check("invariants", [], judge(seen))] },
};

const event = (id: string, [action, args]: readonly [string, Trace["events"][number]["args"]], deps: string[] = []) => ({ id, action, deps, args });
export const vouchersTrace: Trace = {
  schema: "rewind.trace/1", incident: "vouchers", title: "110 of a budget of 100", seed: 0, failure: { invariant: "within-budget", subject: "spring", found: 110 },
  events: [
    event("r1", ["campaign.viewed", { campaign: "spring" }]), event("r2", redeemed("V-2", "spring", 50)), event("r3", redeemed("V-3", "autumn", 10)), event("r4", goesOn("V-3"), ["r3"]),
    event("r5", goesOn("V-2"), ["r2"]), event("r6", ["campaign.viewed", { campaign: "autumn" }]), event("r7", goesOn("V-1")),
  ],
};
