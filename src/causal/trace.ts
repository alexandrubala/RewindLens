import { UsageError } from "../core/usage-error.ts";

export type Scalar = string | number | boolean;

/** One thing that happened, in the order it happened. */
export interface TraceEvent {
  readonly id: string;
  /** What the application is told to do. Its name means something to the application, and nothing to the search. */
  readonly action: string;
  /** Events this one cannot happen without, such as the request a reply belongs to. All of them come earlier. */
  readonly deps: readonly string[];
  readonly args: Readonly<Record<string, Scalar>>;
}

/** The one failure that is being explained. Any other failure is a different matter and never counts as this one. */
export interface Failure {
  readonly invariant: string;
  /** What broke it, such as an order. */
  readonly subject: string;
  /** How badly, such as the number of charges. */
  readonly found: number;
}

export interface Trace {
  readonly schema: "rewind.trace/1";
  readonly incident: string;
  readonly title: string;
  /** Decides who goes first whenever one event wakes several waiting tasks. */
  readonly seed: number;
  readonly failure: Failure;
  readonly events: readonly TraceEvent[];
  /** What whoever wrote it says of its data: made up, or not. Left out where they say nothing. */
  readonly synthetic?: boolean;
}

const MOST_EVENTS = 200;

/** Reads a trace someone wrote. Says exactly what is wrong with it, and guesses at nothing. */
export function parseTrace(value: unknown): Trace {
  const refuse = (why: string): never => {
    throw new UsageError(`this trace cannot be used: ${why}`);
  };
  const isRecord = (each: unknown): each is Record<string, unknown> => typeof each === "object" && each !== null && !Array.isArray(each);
  const text = (each: unknown, what: string): string => (typeof each === "string" && each !== "" ? each : refuse(`${what} has to be a text`));
  const whole = (each: unknown, what: string): number =>
    typeof each === "number" && Number.isSafeInteger(each) && each >= 0 ? each : refuse(`${what} has to be a whole number from 0`);

  if (!isRecord(value) || value["schema"] !== "rewind.trace/1") return refuse('its schema is not "rewind.trace/1"');
  const failure = isRecord(value["failure"]) ? value["failure"] : refuse("it declares no failure");
  const list = Array.isArray(value["events"]) ? (value["events"] as unknown[]) : refuse("it has no list of events");
  if (list.length === 0 || list.length > MOST_EVENTS) return refuse(`it has ${list.length} events, and 1 to ${MOST_EVENTS} are possible`);

  const known = new Set<string>();
  const events = list.map((each, index): TraceEvent => {
    if (!isRecord(each)) return refuse(`event ${index + 1} is not an object`);
    const id = text(each["id"], `the id of event ${index + 1}`);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(id)) return refuse(`${JSON.stringify(id)} is no usable event id`);
    if (known.has(id)) return refuse(`two events have the id ${id}`);
    const deps = each["deps"] ?? [];
    if (!Array.isArray(deps)) return refuse(`the deps of ${id} are not a list`);
    for (const dep of deps) {
      // Also rules out cycles, since a cycle needs an event that depends on a later one.
      if (typeof dep !== "string" || !known.has(dep)) return refuse(`${id} depends on ${JSON.stringify(dep)}, which is no earlier event`);
    }
    const args = each["args"] ?? {};
    if (!isRecord(args) || Object.values(args).some((arg) => !["string", "number", "boolean"].includes(typeof arg))) {
      return refuse(`the args of ${id} have to be texts, numbers, true or false`);
    }
    known.add(id);
    return { id, action: text(each["action"], `the action of ${id}`), deps: [...new Set(deps as string[])], args: args as Record<string, Scalar> };
  });
  const { synthetic } = value;
  if (synthetic !== undefined && typeof synthetic !== "boolean") return refuse("whether it is synthetic has to be true or false");
  return {
    schema: "rewind.trace/1",
    incident: text(value["incident"], "its incident"),
    title: text(value["title"], "its title"),
    seed: whole(value["seed"], "its seed"),
    failure: {
      invariant: text(failure["invariant"], "the failure's invariant"),
      subject: text(failure["subject"], "the failure's subject"),
      found: whole(failure["found"], "what the failure found"),
    },
    events,
    ...(synthetic === undefined ? {} : { synthetic }),
  };
}

/** Positions in the trace, ascending. So a selection always keeps the order in which things happened. */
export type Selection = readonly number[];

/** Which selections of a trace can happen at all, by its declared dependencies. */
export class Dependencies {
  readonly size: number;
  readonly #needs: readonly (readonly number[])[];

  constructor(events: readonly TraceEvent[]) {
    const position = new Map(events.map(({ id }, index) => [id, index]));
    this.size = events.length;
    this.#needs = events.map(({ deps }) => deps.map((dep) => position.get(dep)!));
  }

  /** Whether everything the selected events depend on is selected too. */
  admits(selection: Selection): boolean {
    const chosen = new Set(selection);
    return selection.every((event) => this.#needs[event]!.every((need) => chosen.has(need)));
  }

  /** The smallest admissible selection that holds `wanted`. */
  withNeeds(wanted: Selection): Selection {
    const chosen = new Set(wanted);
    // Needs point backwards only, so one pass from the end finds all of them.
    for (let event = this.size - 1; event >= 0; event--) {
      if (chosen.has(event)) for (const need of this.#needs[event]!) chosen.add(need);
    }
    return [...chosen].sort((a, b) => a - b);
  }

  /** What is left of `selection` without `removed`, and without everything that depended on it. */
  without(selection: Selection, removed: Selection): Selection {
    const gone = new Set(removed);
    return selection.filter((event) => {
      if (this.#needs[event]!.some((need) => gone.has(need))) gone.add(event);
      return !gone.has(event);
    });
  }
}
