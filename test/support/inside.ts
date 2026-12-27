// Plays the answer of `fixtures/environment/look.mjs`, for machines that have no inside. What that program itself finds is
// tested in a real Linux, in test/postgres/environment.test.ts.
import type { FakeExec, FakeRan } from "virtax/testing";
import { LOOK_COMMAND, type Question } from "../../src/providers/virtax/inside.ts";

type Names = readonly string[];
export interface Inside {
  readonly here?: Names;
  /** Null where the machine's own command is not found. */
  readonly command?: Names | null;
  /** How it is called: by its kernel, and by the machine in which its command was started. Left out, both are as the question has them. */
  readonly host?: string;
  readonly startedAs?: string;
  /** False where its command was not started with one name. */
  readonly named?: boolean;
}

export const questionIn = ({ input }: Pick<FakeExec, "input">): Question => JSON.parse(Buffer.from(input).toString("utf8")) as Question;

export const isLook = ({ command }: Pick<FakeExec, "command">): boolean => command.at(-1) === LOOK_COMMAND.at(-1);

const found = (names: Names) => ({ count: names.length, some: names.map((name) => ({ name, known: name === "HOSTNAME" })) });

export function insideOf(exec: Pick<FakeExec, "input">, { here = [], command = [], named = true, ...called }: Inside = {}): FakeRan {
  const { nonce, host, startedAs } = questionIn(exec);
  const own = command === null ? null : [...command, ...(startedAs === (called.startedAs ?? startedAs) ? [] : ["HOSTNAME"])];
  return { output: `\nREWIND-ENVIRONMENT ${nonce} ${JSON.stringify({ host: host === (called.host ?? host), named: own !== null && named, here: found(here), command: own === null ? null : found(own) })}\n`, code: 0 };
}
