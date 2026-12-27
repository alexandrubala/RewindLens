import { UsageError } from "../core/usage-error.ts";
import { checkoutIncident } from "./checkout.ts";
import { inventoryIncident } from "./inventory.ts";
import { holdsIncident } from "./holds.ts";
import type { Incident } from "./incident.ts";
import { ordersIncident } from "./orders.ts";
import { payoutsIncident } from "./payouts.ts";

const INCIDENTS: readonly Incident[] = [checkoutIncident, inventoryIncident, payoutsIncident, ordersIncident, holdsIncident];

export const incidentIds = INCIDENTS.map(({ id }) => id);

export function incidentOf(id: string): Incident {
  const incident = INCIDENTS.find((each) => each.id === id);
  if (incident === undefined) throw new UsageError(`no such incident: ${id}. There is ${incidentIds.join(" and ")}`);
  return incident;
}
