import { digestOf, sha256 } from "../core/canonical.ts";
import type { Incident } from "../incidents/incident.ts";
import { REPLAY, REPLAY_COMMAND, replayInput, SERVICE, serviceCommand, type Job, type Lab } from "./lab.ts";
import type { TraceEvent } from "./trace.ts";

/**
 * How one kind of application is run inside a machine and spoken to there. The labs, the diagnosis and the search know an
 * application only through this, so a new kind of application is a new adapter and no change to any of them.
 *
 * What the program inside has to do is written down in guides/adapters.md, and `test/support/adapter-contract.ts` tests it.
 */
export interface Adapter {
  readonly id: string;
  /** Digest of all that runs in the machine besides the application's own code. It goes into every report. */
  readonly sha256: string;
  /** What the machine's image has to hold besides Node 22, for people to read. Empty when Node is enough. */
  readonly needs: readonly string[];
  /**
   * The machine's own command, for Node. It hosts the application and takes jobs, at this port of the loopback interface or
   * at a place that only `ask` can reach. Once it takes them it says `{"listening":<port>}`, with this port in either case.
   *
   * `locked` where that interface is not the machine's own, as on this computer, whose other programs and web pages can
   * reach it as well. The program then finds a secret in `await globalThis.rewindSecret`, which it takes from there before
   * the application runs, and does no job without it.
   */
  serve(port: number, app: string, locked?: boolean): string[];
  /** The command, for Node, that hands over one job from inside the machine. It reads `question` from standard input. */
  readonly ask: readonly string[];
  question(port: number, job: Job, secret?: string): string;
  /** Why this event could never be sent to the application, or null. Asked before any machine is made. */
  problemWith?(event: TraceEvent): string | null;
}

/** The applications this project began with: one module of suspended async functions, on a scheduler of our own. */
export const tasksAdapter: Adapter = {
  id: "tasks",
  sha256: digestOf([sha256(SERVICE), sha256(REPLAY)]),
  needs: [],
  serve: serviceCommand,
  ask: REPLAY_COMMAND,
  question: replayInput,
};

export const adapterOf = ({ adapter }: Pick<Incident, "adapter">): Adapter => adapter ?? tasksAdapter;

/** A lab that runs one kind of application cannot be asked about another. Says so before anything is made. */
export function assertFits(lab: Lab, incident: Incident, events: readonly TraceEvent[]): Adapter {
  const adapter = adapterOf(incident);
  const hosted = lab.adapter ?? tasksAdapter;
  if (hosted.sha256 !== adapter.sha256) throw new Error(`${incident.id} runs on the adapter ${adapter.id}, and this lab was made for ${hosted.id}`);
  for (const event of events) {
    const problem = adapter.problemWith?.(event) ?? null;
    if (problem !== null) throw new Error(`${event.id} cannot be sent: ${problem}`);
  }
  return adapter;
}
