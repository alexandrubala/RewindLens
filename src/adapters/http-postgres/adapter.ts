import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Adapter } from "../../causal/adapter.ts";
import { REPLAY, REPLAY_COMMAND, type Job } from "../../causal/lab.ts";
import type { Failure, TraceEvent } from "../../causal/trace.ts";
import { digestOf, sha256 } from "../../core/canonical.ts";
import { UsageError } from "../../core/usage-error.ts";
import { isRecord, type Observation } from "../../incidents/incident.ts";
import { argumentsOf, GATE_FILE, parseConfig, type HttpPostgresConfig } from "./config.ts";

const GUEST = join(import.meta.dirname, "../../../fixtures/http-postgres");
const AGENT = readFileSync(join(GUEST, "agent.mjs"), "utf8");
const GATE = readFileSync(join(GUEST, "gate.mjs"), "utf8");
/** Linux takes no single argument of 128 KiB or more, and the whole application is one. */
const MOST_BYTES = 120 * 1024;

export interface HttpPostgresApplication {
  readonly adapter: Adapter;
  /** The text of `app.repairable`: what an incident gives as its `app`, and what its repairs edit. */
  readonly app: string;
  readonly config: HttpPostgresConfig;
}

/**
 * An HTTP application on PostgreSQL, from a directory with its `adapter.json` and the files that names. See
 * guides/adapters.md. The machine runs a real PostgreSQL server; nothing here or in the machine imitates one.
 */
export function httpPostgres(directory: string): HttpPostgresApplication {
  const read = (path: string): string => {
    try {
      return readFileSync(join(directory, path), "utf8");
    } catch (error) {
      throw new UsageError(`cannot read ${join(directory, path)}: ${(error as Error).message}`);
    }
  };
  let value: unknown;
  try {
    value = JSON.parse(read("adapter.json"));
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`${join(directory, "adapter.json")} is not JSON: ${(error as Error).message}`);
  }
  const config = parseConfig(value);
  const files = { ...Object.fromEntries(config.app.files.map((path) => [path, read(path)])), [GATE_FILE]: GATE };
  return { adapter: adapterFor(config, files, config.database.setup.map((file) => ({ file, sql: read(file) }))), app: read(config.app.repairable), config };
}

function adapterFor(config: HttpPostgresConfig, files: Readonly<Record<string, string>>, setup: readonly { file: string; sql: string }[]): Adapter {
  const { app, database, actions, observe, invariants, limits } = config;
  const bundle = { app, database: { ...database, setup }, actions, observe, invariants, limits };
  return {
    id: `http-postgres:${config.id}`,
    sha256: digestOf([sha256(AGENT), sha256(REPLAY), digestOf(bundle), digestOf(files)]),
    needs: ["PostgreSQL 17"],
    serve: (port, source) => {
      const whole = JSON.stringify({ ...bundle, files: { ...files, [app.repairable]: source } });
      if (Buffer.byteLength(whole) > MOST_BYTES) throw new UsageError(`the application and its configuration are ${Buffer.byteLength(whole)} bytes, and at most ${MOST_BYTES} fit into a machine's command`);
      return ["node", "--input-type=module", "-e", AGENT, String(port), whole];
    },
    ask: REPLAY_COMMAND,
    // The machine takes jobs only once the database and the application are ready.
    question: (port: number, job: Job) => JSON.stringify({ port, readyMs: limits.bootMs + 5000, job }),
    problemWith: ({ action: name, args }: TraceEvent) => {
      const action = Object.hasOwn(actions, name) ? actions[name] : undefined;
      if (action === undefined) return `${config.id} has no action ${name}. It has ${Object.keys(actions).join(", ")}`;
      const missing = argumentsOf(action).find((argument) => !Object.hasOwn(args, argument));
      return missing === undefined ? null : `${name} needs the argument ${missing}`;
    },
  };
}

/** What a machine on this adapter reports as its state. */
export interface HttpPostgresState {
  readonly tables: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;
  readonly invariants: readonly Failure[];
  /** The application's connections, as PostgreSQL itself describes them. */
  readonly sessions: readonly { readonly name: string; readonly state: string; readonly statement: string; readonly blockedBy: readonly string[] }[];
  /** Requests that wait at a gate, and what the application says it had read by then. */
  readonly gates: readonly { readonly gate: string; readonly task: string; readonly seen: unknown }[];
  /** Every answer the application has given so far, in the order of the requests. A status of 0 is a broken connection. */
  readonly answers: readonly { readonly task: string; readonly status: number; readonly body: unknown }[];
}

/** Reads what a machine reported. Throws at anything unexpected, which makes a replay inconclusive and never a finding. */
export function stateOf({ state }: Observation, { observe }: Pick<HttpPostgresConfig, "observe">): HttpPostgresState {
  const lists = (value: unknown): value is Record<string, unknown>[] => Array.isArray(value) && value.every(isRecord);
  const whole =
    isRecord(state) &&
    isRecord(state["tables"]) &&
    Object.keys(observe).every((name) => lists((state["tables"] as Record<string, unknown>)[name])) &&
    lists(state["invariants"]) &&
    state["invariants"].every(({ invariant, subject, found }) => typeof invariant === "string" && typeof subject === "string" && Number.isSafeInteger(found)) &&
    lists(state["sessions"]) &&
    state["sessions"].every(({ name, blockedBy }) => typeof name === "string" && Array.isArray(blockedBy)) &&
    lists(state["gates"]) &&
    lists(state["answers"]) &&
    state["answers"].every(({ task, status }) => typeof task === "string" && Number.isInteger(status));
  if (!whole) throw new Error("the machine's report of its database does not have the expected shape");
  return state as unknown as HttpPostgresState;
}
