import { UsageError } from "../../core/usage-error.ts";
import { assertRelativePath } from "../../core/paths.ts";
import { isKeptForSecrets, withoutSecrets } from "../../core/secrets.ts";

/** What an event does: send one request, or let go on one that waits at a gate. */
export type Action =
  | {
      /** What to call the request in a report, such as `order {order}`. */
      readonly task: string;
      readonly request: readonly [method: string, path: string];
      readonly body?: unknown;
    }
  | { readonly release: string };

/**
 * All that has to be said of an HTTP application on PostgreSQL to have it replayed. It is data and no code. `{name}` in a
 * task, a path, a body or a gate stands for the event's argument of that name.
 */
export interface HttpPostgresConfig {
  readonly schema: "rewind.http-postgres/1";
  readonly id: string;
  readonly app: {
    /** Run without a shell, in a directory with `files`, `repairable` and `rewind-gate.mjs`. */
    readonly command: readonly string[];
    readonly files: readonly string[];
    /** The one file that repairs may change. It is the application's code as far as a report is concerned. */
    readonly repairable: string;
    /** Given to the application as PORT. */
    readonly port: number;
    /** Answers 200 once the application is ready. */
    readonly health: string;
    /** Answers 200 to a POST once `repairable` was read again. */
    readonly reload: string;
  };
  readonly database: {
    readonly name: string;
    readonly role: string;
    /** SQL files, each run as `role` in one transaction, in this order. */
    readonly setup: readonly string[];
    /** The `application_name` of every connection the application opens at its start and keeps. */
    readonly sessions: readonly string[];
  };
  readonly actions: Readonly<Record<string, Action>>;
  /** Queries that show the books. Their rows are in every observation, and must not hold times or random ids. */
  readonly observe: Readonly<Record<string, string>>;
  /** Queries that find what is broken: a row of a text `subject` and a whole number `found` for each. None when all is well. */
  readonly invariants: Readonly<Record<string, string>>;
  readonly limits: {
    /** For the database, its setup and the application to be ready. */
    readonly bootMs: number;
    /** For the application to come to rest after one event. */
    readonly settleMs: number;
  };
}

/** Kept free. The other kind of application takes its jobs there, and nobody should be able to pass for that. */
export const AGENT_PORT = 8080;
export const GATE_FILE = "rewind-gate.mjs";
const DEFAULT_LIMITS = { bootMs: 40_000, settleMs: 10_000 };
/** `json_build_object` takes 100 arguments, two for each. */
const MOST_QUERIES = 40;
/** Files, words of a command, sessions. */
const MOST_LISTED = 100;

/** Reads a configuration someone wrote. Says exactly what is wrong with it, and guesses at nothing. */
export function parseConfig(value: unknown): HttpPostgresConfig {
  const refuse = (why: string): never => {
    throw new UsageError(`this adapter configuration cannot be used: ${why}`);
  };
  const record = (each: unknown, what: string, known?: readonly string[]): Record<string, unknown> => {
    if (typeof each !== "object" || each === null || Array.isArray(each)) return refuse(`${what} has to be an object`);
    const odd = known === undefined ? undefined : Object.keys(each).find((key) => !known.includes(key));
    if (odd !== undefined) return refuse(`${what} has ${JSON.stringify(odd)}, which means nothing here`);
    return each as Record<string, unknown>;
  };
  const text = (each: unknown, what: string): string => (typeof each === "string" && each.trim() !== "" ? each : refuse(`${what} has to be a text`));
  const named = (each: unknown, what: string, form: RegExp, like: string): string => (form.test(text(each, what)) ? (each as string) : refuse(`${what} has to be ${like}, and is ${withoutSecrets(JSON.stringify(each))}`));
  const list = <Item>(each: unknown, what: string, item: (value: unknown, what: string) => Item, least = 1): Item[] =>
    Array.isArray(each) && each.length >= least && each.length <= MOST_LISTED ? each.map((one, index) => item(one, `${what}[${index}]`)) : refuse(`${what} has to be a list${least > 0 ? ` of at least ${least}` : ""}, and of at most ${MOST_LISTED}`);
  const whole = (each: unknown, what: string, least: number, most: number): number =>
    typeof each === "number" && Number.isInteger(each) && each >= least && each <= most ? each : refuse(`${what} has to be a whole number from ${least} to ${most}`);
  const file = (each: unknown, what: string): string => {
    const path = text(each, what);
    if (isKeptForSecrets(path)) return refuse(`${what} is ${JSON.stringify(path)}, a file that programs keep secrets in. All of these files are in the machine's command and in every snapshot. It was not read`);
    try {
      return assertRelativePath(path);
    } catch (error) {
      return refuse(`${what}: ${(error as Error).message}`);
    }
  };
  const page = (each: unknown, what: string) => named(each, what, /^\/[^\s?#]*$/, "a path that starts with /");
  const identifier = (each: unknown, what: string) => named(each, what, /^[a-z][a-z0-9_]{0,40}$/, "a lower-case SQL name");
  const queries = (each: unknown, what: string): Record<string, string> => {
    const found = Object.entries(record(each, what));
    if (found.length === 0 || found.length > MOST_QUERIES) return refuse(`${what} has ${found.length} queries, and 1 to ${MOST_QUERIES} are possible`);
    return Object.fromEntries(
      found.map(([name, sql]) => {
        named(name, `a name in ${what}`, /^[a-z][a-z0-9_-]{0,40}$/, "of lower-case letters, digits, - and _");
        const query = Array.isArray(sql) ? list(sql, `${what}.${name}`, text).join("\n") : text(sql, `${what}.${name}`);
        // It is put inside another one.
        if (!/^\s*(?:select|with|values|table)\b/i.test(query) || query.trimEnd().endsWith(";")) return refuse(`${what}.${name} has to be one query, without a semicolon after it`);
        return [name, query];
      }),
    );
  };

  const top = record(value, "it", ["schema", "id", "app", "database", "actions", "observe", "invariants", "limits"]);
  if (top["schema"] !== "rewind.http-postgres/1") return refuse('its schema is not "rewind.http-postgres/1"');
  const app = record(top["app"], "app", ["command", "files", "repairable", "port", "health", "reload"]);
  const database = record(top["database"], "database", ["name", "role", "setup", "sessions"]);
  const limits = record(top["limits"] ?? {}, "limits", ["bootMs", "settleMs"]);

  const files = list(app["files"] ?? [], "app.files", file, 0);
  const repairable = file(app["repairable"], "app.repairable");
  const all = [...files, repairable];
  const twice = all.find((path, index) => path === GATE_FILE || path.startsWith("node_modules/") || all.indexOf(path) !== index);
  if (twice !== undefined) return refuse(`${twice} is there twice, or is a name this adapter uses itself`);
  const port = whole(app["port"], "app.port", 1024, 65_535);
  if (port === AGENT_PORT) return refuse(`app.port cannot be ${AGENT_PORT}, which is kept for the machine itself`);
  const role = identifier(database["role"], "database.role");
  if (role === "postgres" || role.startsWith("pg_") || role.startsWith("rewind_")) return refuse(`database.role cannot be ${role}. The application gets a role of its own, and never the server's`);
  const sessions = list(database["sessions"], "database.sessions", (each, what) => named(each, what, /^[A-Za-z][A-Za-z0-9_-]{0,40}$/, "of letters, digits, - and _"));
  if (new Set(sessions).size !== sessions.length) return refuse("database.sessions has a name twice, and nobody could tell the two apart");

  const actions = Object.fromEntries(
    Object.entries(record(top["actions"], "actions")).map(([name, each]): [string, Action] => {
      const what = `actions.${name}`;
      const action = record(each, what, ["task", "request", "body", "release"]);
      if (action["release"] !== undefined) {
        if (Object.keys(action).length > 1) return refuse(`${what} either opens a gate or sends a request, and not both`);
        return [name, { release: text(action["release"], `${what}.release`) }];
      }
      const request = list(action["request"], `${what}.request`, text, 2);
      if (request.length !== 2) return refuse(`${what}.request has to be a method and a path`);
      const [method, path] = [named(request[0], `${what}.request[0]`, /^(?:GET|POST|PUT|PATCH|DELETE)$/, "GET, POST, PUT, PATCH or DELETE"), page(request[1], `${what}.request[1]`)];
      return [name, { task: text(action["task"], `${what}.task`), request: [method, path], ...(action["body"] === undefined ? {} : { body: action["body"] }) }];
    }),
  );
  if (Object.keys(actions).length === 0) return refuse("it has no actions, so no event could do anything");

  return {
    schema: "rewind.http-postgres/1",
    id: named(top["id"], "id", /^[a-z][a-z0-9-]{0,40}$/, "of lower-case letters, digits and -"),
    app: { command: list(app["command"], "app.command", text), files, repairable, port, health: page(app["health"], "app.health"), reload: page(app["reload"], "app.reload") },
    database: { name: identifier(database["name"], "database.name"), role, setup: list(database["setup"], "database.setup", file), sessions },
    actions,
    observe: queries(top["observe"], "observe"),
    invariants: queries(top["invariants"], "invariants"),
    limits: {
      bootMs: whole(limits["bootMs"] ?? DEFAULT_LIMITS.bootMs, "limits.bootMs", 1000, 600_000),
      settleMs: whole(limits["settleMs"] ?? DEFAULT_LIMITS.settleMs, "limits.settleMs", 100, 600_000),
    },
  };
}

/** Every `{name}` anywhere in a template. */
export function argumentsOf(template: unknown): string[] {
  if (typeof template === "string") return [...template.matchAll(/\{(\w+)\}/g)].map(([, name]) => name!);
  if (Array.isArray(template)) return template.flatMap(argumentsOf);
  if (typeof template === "object" && template !== null) return Object.values(template).flatMap(argumentsOf);
  return [];
}
