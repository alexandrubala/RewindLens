import { UsageError } from "../core/usage-error.ts";

/** What a text of a report is there to say. */
export type Kind =
  | "run id" | "provider" | "incident" | "incident title" | "adapter" | "trace title" | "event" | "rehearsed event" | "action" | "argument name" | "argument"
  | "invariant" | "subject" | "task" | "note" | "refusal" | "check" | "continuity" | "reason" | "missing" | "stopped" | "problem" | "search problem"
  | "repair" | "repair title" | "hypothesis" | "provenance";

/** Whether a text says what it is there for in words that were read before. What a kind has no word for is not known. */
export type Vocabulary = Readonly<Record<Kind, (text: string) => boolean>>;

/**
 * A report is read as something foreign, whoever wrote it and whatever its digests say. A digest shows that a file was not
 * changed since it was sealed, and anybody can seal one.
 */
export class Reading {
  readonly #vocabulary: Vocabulary | null;
  readonly #unknown = new Map<string, Kind>();

  /** Without a vocabulary, as for an incident that nobody here has read, no text is known. */
  constructor(vocabulary: Vocabulary | null) {
    this.#vocabulary = vocabulary;
  }

  /** Takes a text over, and keeps in mind where one was that nobody is known to have read. It never says what that text was. */
  text(value: string, kind: Kind, path: string): string {
    if (this.#vocabulary === null || !this.#vocabulary[kind](value)) this.#unknown.set(path, kind);
    return value;
  }

  get unknown(): string[] {
    return [...this.#unknown].map(([path, kind]) => `${path} has another ${kind} than those that were read`);
  }
}

/** Takes over one part of a report, or refuses all of it when that part is not what it has to be. */
export type Rule<T> = (value: unknown, path: string, reading: Reading) => T;

const refuse = (path: string, why: string): never => {
  throw new UsageError(`nothing was published: ${path} ${why}`);
};
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const matching = (form: RegExp, what: string): Rule<string> => (value, path) => (typeof value === "string" && form.test(value) ? value : refuse(path, `is no ${what}`));

export const flag: Rule<boolean> = (value, path) => (typeof value === "boolean" ? value : refuse(path, "is neither true nor false"));
export const count: Rule<number> = (value, path) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : refuse(path, "is no whole number from 0"));
export const whole: Rule<number> = (value, path) => (Number.isSafeInteger(value) ? (value as number) : refuse(path, "is no whole number"));
export const millis: Rule<number> = (value, path) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : refuse(path, "is no time"));
export const digest = matching(/^[0-9a-f]{64}$/, "SHA-256 digest");
/** As `Date.prototype.toISOString` writes it. `Date.parse` also takes a date with anything in brackets behind it. */
export const instant = matching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/, "time of the form 2026-01-31T12:00:00.000Z");
/** Long texts are neither names nor sentences. */
const MOST_TEXT = 2000;
export const said =
  (kind: Kind): Rule<string> =>
  (value, path, reading) =>
    typeof value !== "string" ? refuse(path, "is no text") : value.length > MOST_TEXT ? refuse(path, `is longer than ${MOST_TEXT} characters`) : reading.text(value, kind, path);
export const oneOf =
  <const T extends string>(...allowed: readonly T[]): Rule<T> =>
  (value, path) =>
    allowed.find((each) => each === value) ?? refuse(path, `is none of ${allowed.join(", ")}`);
export const nullable =
  <T>(rule: Rule<T>): Rule<T | null> =>
  (value, path, reading) =>
    value === null ? null : rule(value, path, reading);
export const optional =
  <T>(rule: Rule<T>): Rule<T | undefined> =>
  (value, path, reading) =>
    value === undefined ? undefined : rule(value, path, reading);
export const list =
  <T>(rule: Rule<T>): Rule<T[]> =>
  (value, path, reading) =>
    Array.isArray(value) ? value.map((each) => rule(each, `${path}[]`, reading)) : refuse(path, "is no list");

/** The arguments of an event. Their names are the application's own, so they are read like everything else it says. */
export const args: Rule<Record<string, string | number | boolean>> = (value, path, reading) => {
  if (!isObject(value)) return refuse(path, "is no object");
  return Object.fromEntries(
    Object.entries(value).map(([name, argument]) => {
      reading.text(name, "argument name", `${path}, by its name,`);
      if (typeof argument === "string") return [name, said("argument")(argument, `${path}.*`, reading)];
      if (typeof argument === "boolean" || (typeof argument === "number" && Number.isFinite(argument))) return [name, argument];
      return refuse(`${path}.*`, "is no text, no number and neither true nor false");
    }),
  );
};

type Shaped<Fields> = { readonly [Name in keyof Fields]: Fields[Name] extends Rule<infer T> ? T : never };

/** An object with these fields and no other: what is not named here is left out, at every depth. */
export const shape =
  <Fields extends Readonly<Record<string, Rule<unknown>>>>(fields: Fields): Rule<Shaped<Fields>> =>
  (value, path, reading) => {
    if (!isObject(value)) return refuse(path === "" ? "the report" : path, "is no object");
    const taken = Object.entries(fields).map(([name, rule]) => [name, rule(Object.hasOwn(value, name) ? value[name] : undefined, path === "" ? name : `${path}.${name}`, reading)] as const);
    return Object.fromEntries(taken.filter(([, each]) => each !== undefined)) as Shaped<Fields>;
  };
