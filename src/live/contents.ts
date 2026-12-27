import { adapterOf } from "../causal/adapter.ts";
import type { Trace } from "../causal/trace.ts";
import type { Incident } from "../incidents/incident.ts";
import type { Contents, Part } from "./capture-policy.ts";

const inJson = (what: string, data: unknown): Part => ({ what, text: JSON.stringify(data), data });

/** Everything of a diagnosis or a benchmark that gets into a machine. */
export function contentsOf(incident: Incident, trace: Trace): Contents {
  const command = adapterOf(incident).serve(8080, incident.app);
  return {
    own: incident.synthetic === true ? null : `the trace of ${incident.id}`,
    parts: [
      { what: `the application ${incident.id}`, text: command.join("\n"), words: command },
      inJson("the trace", { title: trace.title, events: trace.events }),
      inJson("the warm-up", incident.warmUp),
      inJson("the rehearsals", [incident.ordinary.events, incident.cleanRoom.events]),
      inJson("the repairs", incident.interventions),
    ],
  };
}
