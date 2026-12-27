// Plays the answer of `fixtures/environment/look.mjs`, for machines that have no inside. What that program itself finds is
// tested in a real Linux, in test/postgres/environment.test.ts.
import type { FakeExec, FakeRan } from "virtax/testing";
import { LOOK_COMMAND, type Question } from "../../src/providers/virtax/inside.ts";

type Names = readonly string[];
export interface Inside {
  readonly here?: Names;
  /** Null where the machine's own command is not found. */
  readonly command?: Names | null;
}

export const isLook = ({ command }: Pick<FakeExec, "command">): boolean => command.at(-1) === LOOK_COMMAND.at(-1);

const found = (names: Names) => ({ count: names.length, some: names.map((name) => ({ name, known: false })) });

export function insideOf({ input }: Pick<FakeExec, "input">, { here = [], command = [] }: Inside = {}): FakeRan {
  const { nonce } = JSON.parse(Buffer.from(input).toString("utf8")) as Question;
  return { output: `\nREWIND-ENVIRONMENT ${nonce} ${JSON.stringify({ here: found(here), command: command === null ? null : found(command) })}\n`, code: 0 };
}
