// The incident `holds` without a database: which witness it has to have, and that the pages about it say what is so.
import assert from "node:assert/strict";
import { test } from "node:test";
import { incidentOf } from "../../src/incidents/index.ts";
import { patched, readTrace, tracePath } from "../../src/incidents/incident.ts";
import { byHand, selectionsOf } from "../support/holds-by-hand.ts";

const { events } = readTrace(tracePath("holds"));
const incident = incidentOf("holds");

test("one selection of three events is the only shortest one that sells the lamp twice, by hand and out of all there are", () => {
  const all = selectionsOf(events);
  const failing = all.filter((chosen) => byHand(chosen) === "reproduces").map((chosen) => chosen.map(({ id }) => id));
  const shortest = Math.min(...failing.map(({ length }) => length));
  assert.deepEqual(failing.filter(({ length }) => length === shortest), [["h05", "h07", "h11"]]);
  // As many as an exact search has to rule out: the captured moment, 9 events that need no other, and 39 pairs.
  assert.deepEqual([0, 1, 2].map((length) => all.filter((chosen) => chosen.length === length).length), [1, 9, 39]);
  assert.equal(byHand(events), "reproduces");
  assert.deepEqual([byHand([]), byHand(events.filter(({ id }) => id !== "h05" && id !== "h10"))], ["clean", "invalid"]);
});

test("the order of the three matters: a customer who comes before the card is approved is refused, as it should be", () => {
  const [approved, second, paid] = ["h05", "h07", "h11"].map((id) => events.find((event) => event.id === id)!);
  assert.equal(byHand([approved!, second!, paid!]), "reproduces");
  assert.equal(byHand([second!, approved!]), "clean");
  assert.equal(byHand([second!, approved!, paid!]), "invalid");
});

test("every repair changes the rules alone, and each of them something else", () => {
  const repaired = incident.interventions.map((each) => patched(incident.app, each));
  assert.equal(new Set([incident.app, ...repaired]).size, incident.interventions.length + 1);
  for (const source of repaired) for (const name of ["hold", "pay", "settle", "cancel"]) assert.match(source, new RegExp(`export async function ${name}\\(`));
});

test("the shop is judged from the rows as well as by SQL, and a disagreement is no finding", () => {
  // Two lamps are paid for, and one was ever delivered. H-203 has cancelled, so its lamp is none that was sold.
  const seen = ({ invariants = [{ invariant: "no-oversell", subject: "LAMP", found: 2 }], paid = ["H-201", "H-204"] }: { invariants?: object[]; paid?: string[] } = {}) => ({
    state: {
      tables: {
        stock: [{ sku: "LAMP", price: 90, on_hand: -1 }],
        deliveries: [{ sku: "LAMP", units: 1 }],
        orders: ["H-201", "H-203", "H-204"].map((id) => ({ id, status: paid.includes(id) ? "paid" : "cancelled" })),
        order_lines: ["H-201", "H-203", "H-204"].map((order) => ({ order_id: order, sku: "LAMP", quantity: 1 })),
        holds: [],
      },
      invariants, sessions: [], gates: [], answers: [],
    },
    waiting: [],
  });
  assert.deepEqual(incident.judge(seen()), [{ invariant: "no-oversell", subject: "LAMP", found: 2 }]);
  assert.deepEqual(incident.judge(seen({ invariants: [], paid: ["H-201"] })), []);
  // SQL that sees nothing, sees another number, or sees what is not there.
  for (const [invariants, paid] of [[[], ["H-201", "H-204"]], [[{ invariant: "no-oversell", subject: "LAMP", found: 3 }], ["H-201", "H-204"]], [[{ invariant: "no-oversell", subject: "LAMP", found: 2 }], ["H-201"]]] as [object[], string[]][]) {
    assert.throws(() => incident.judge(seen({ invariants, paid })), /disagree/);
  }
  // What SQL alone looks at is passed on as it is.
  const other = { invariant: "stock-adds-up", subject: "LAMP", found: 0 };
  assert.deepEqual(incident.judge(seen({ invariants: [other], paid: ["H-201"] })), [other]);
});
