// The few forms in which a value of a private report may become public. Shared by the demo and by the cited figures.

/** A report that must not be shown, or cannot be. The message never quotes the report. */
export class Refused extends Error {}

export const need: (holds: boolean, otherwise: string) => asserts holds = (holds, otherwise) => {
  if (!holds) throw new Refused(otherwise);
};
export function raise(why: string): never {
  throw new Refused(why);
}

const matching = (form: RegExp, what: string) => (value: unknown): string => {
  need(typeof value === "string" && form.test(value), `${what} does not have the expected form`);
  return value;
};
export const runId = matching(/^\d{8}T\d{6}Z-[0-9a-f]{8}$/, "a run id");
export const instant = matching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/, "a time");
export const digest = matching(/^[0-9a-f]{64}$/, "a digest");
export const count = (value: unknown, what: string): number => {
  need(Number.isSafeInteger(value) && (value as number) >= 0, `${what} is not a whole number`);
  return value as number;
};
export const millis = (value: unknown, what: string): number => {
  need(typeof value === "number" && Number.isFinite(value) && value >= 0, `${what} is not a time`);
  return value;
};
