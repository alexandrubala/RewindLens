// TEST ONLY. An adapter written from guides/adapters.md alone, for the guest beside it. Nothing in src/ knows of it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Adapter } from "../../../src/causal/adapter.ts";
import type { Trace } from "../../../src/causal/trace.ts";
import { digestOf, sha256 } from "../../../src/core/canonical.ts";
import { check, happens, type Incident, type Observation } from "../../../src/incidents/incident.ts";

const [GUEST, ASK] = ["guest.mjs", "ask.mjs"].map((name) => readFileSync(join(import.meta.dirname, name), "utf8")) as [string, string];

export const tallyAdapter: Adapter = {
  id: "tally",
  sha256: digestOf([sha256(GUEST), sha256(ASK)]),
  needs: [],
  serve: (port, app) => ["node", "--input-type=module", "-e", GUEST, String(port), app],
  ask: ["node", "--input-type=module", "-e", ASK],
  question: (port, job) => `${port}\n${JSON.stringify(job)}`,
};

const board = ({ state }: Observation) => state as { score: number; done: [string, number][] };
const judge = (seen: Observation) => {
  const { score, done } = board(seen);
  const sum = done.reduce((total, [, adds]) => total + adds, 0);
  return score === sum ? [] : [{ invariant: "adds-up", subject: "score", found: score }];
};
const allOf = (names: string[]) => (seen: Observation) => [check("done", names, board(seen).done.map(([name]) => name).sort()), check("adds-up", [], judge(seen))];

export const tallyIncident: Incident = {
  id: "tally",
  title: "Synthetic board: Ann has read the score and not written yet",
  synthetic: true,
  adapter: tallyAdapter,
  app: "write what was worked out",
  oracleSha256: sha256("tally"),
  warmUp: happens([["reads", { name: "Ann", adds: 5 }]]),
  warm: (seen) => [check("draft", [{ key: "Ann", task: "Ann has read 0" }], seen.waiting)],
  judge,
  interventions: [
    { id: "add", title: "Add to the score", hypothesis: "The score that was read is old by then.", provenance: "fixture", edits: [{ find: "write what was worked out", replace: "add to what is there" }] },
    { id: "none", title: "Change nothing", hypothesis: "It was a coincidence.", provenance: "fixture", edits: [] },
  ],
  afterRepair: allOf(["Ann", "Bob"]),
  ordinary: { events: happens([["writes", { name: "Ann" }], ["reads", { name: "Cid", adds: 1 }], ["writes", { name: "Cid" }]]), judge: allOf(["Ann", "Cid"]) },
  cleanRoom: { events: happens([["reads", { name: "Dan", adds: 1 }], ["reads", { name: "Eve", adds: 2 }], ["writes", { name: "Dan" }], ["writes", { name: "Eve" }]]), judge: allOf(["Dan", "Eve"]) },
};

const event = (id: string, action: string, args = {}, deps: string[] = []) => ({ id, action, deps, args });
export const tallyTrace: Trace = {
  schema: "rewind.trace/1", incident: "tally", title: "Bob's points are gone", seed: 0, failure: { invariant: "adds-up", subject: "score", found: 5 },
  events: [event("t1", "coughs"), event("t2", "reads", { name: "Bob", adds: 3 }), event("t3", "coughs"), event("t4", "writes", { name: "Bob" }, ["t2"]), event("t5", "writes", { name: "Ann" }), event("t6", "coughs")],
};
