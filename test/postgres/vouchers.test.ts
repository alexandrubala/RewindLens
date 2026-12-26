// The same contract, with a second application on the same adapter. It took a configuration, and no change to src/.
import { keepsTheContract } from "../support/adapter-contract.ts";
import { containerLab, withoutPostgres } from "../support/containers.ts";
import { vouchersIncident, vouchersTrace } from "../support/vouchers/vouchers.ts";

keepsTheContract({
  name: "HTTP on PostgreSQL, write skew", incident: vouchersIncident, trace: vouchersTrace, witness: ["r2", "r5", "r7"],
  impossible: { id: "x", action: "voucher.goes-on", deps: [], args: { voucher: "V-9" } }, verdicts: ["fixes", "does-not-fix"],
  lab: () => containerLab(vouchersIncident.adapter!), skip: withoutPostgres,
});
