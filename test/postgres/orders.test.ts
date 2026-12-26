// The adapter contract on real PostgreSQL, with the shop of the incident `orders`.
import { incidentOf } from "../../src/incidents/index.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { keepsTheContract } from "../support/adapter-contract.ts";
import { containerLab, withoutPostgres } from "../support/containers.ts";

const incident = incidentOf("orders");

keepsTheContract({
  name: "HTTP on PostgreSQL, a stale read", incident, trace: readTrace(tracePath("orders")), witness: ["p06", "p08", "p11"],
  impossible: { id: "x", action: "order.continues", deps: [], args: { order: "O-999" } }, verdicts: ["fixes", "does-not-fix", "does-not-fix", "regression"],
  lab: () => containerLab(incident.adapter!), skip: withoutPostgres,
});
