// What a machine of the vendor's gives by itself goes by its one value and its one place, and never by its name. Here for a command
// that is run in a machine, which can be tried without one. For the machine's own command see test/postgres/environment.test.ts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { LOOK_COMMAND } from "../../src/providers/virtax/inside.ts";
import { CANARY, lookWith, MEASURED, wrongFor } from "../support/given.ts";
import { NONCE } from "../support/due.ts";

/** Runs the program as a machine would, and gives what it says of the variables with these names. */
async function seen(look: readonly string[], env: Readonly<Record<string, string>>): Promise<object[]> {
  const child = spawn(process.execPath, look.slice(1), { env: { PATH: "/bin", ...env }, stdio: ["pipe", "pipe", "ignore"] });
  child.stdin.end(JSON.stringify({ nonce: NONCE, env: { PATH: "/bin" }, command: "0".repeat(64), program: "node", readyMs: 0, host: "x", startedAs: "x" }));
  let output = "";
  for await (const part of child.stdout) output += part;
  assert.ok(!output.includes(CANARY), "a value was repeated");
  const { here } = JSON.parse(output.trim().slice(`REWIND-ENVIRONMENT ${NONCE} `.length)) as { here: { some: { name: string; known: boolean }[] } };
  // A Mac gives its own programs one more, which is none of this.
  return here.some.filter(({ name }) => Object.hasOwn(env, name));
}

test("the rule, with a table that is made up: the one value in the one place, and nothing else", { timeout: 60_000 }, async () => {
  const look = lookWith({ here: { MADE_UP: "/made/up" }, command: { ELSEWHERE: "x" } });
  assert.deepEqual(await seen(look, { MADE_UP: "/made/up" }), []);
  await Promise.all(["", "/made/up ", "/made/up/", "/MADE/UP", `/made/up${CANARY}`, CANARY].map(async (value) => assert.deepEqual(await seen(look, { MADE_UP: value }), [{ name: "MADE_UP", known: true }], JSON.stringify(value))));
  // Right for the machine's own command, and not for one that is run in it.
  assert.deepEqual(await seen(look, { ELSEWHERE: "x" }), [{ name: "ELSEWHERE", known: false }]);
  // One that is right does not cover for what stands beside it.
  assert.deepEqual(await seen(look, { MADE_UP: "/made/up", made_up: "/made/up", MADE_UP_2: CANARY }), [{ name: "MADE_UP_2", known: false }, { name: "made_up", known: false }]);
});

for (const measured of MEASURED) {
  const { name, place, value } = measured;
  test(`${name}: ${value === null ? "nobody has read its value yet, so every one is refused" : `its one value, and only ${place === "here" ? "for a command that is run" : "for the machine's own command"}`}`, { timeout: 60_000 }, async () => {
    if (value !== null) assert.deepEqual(await seen(LOOK_COMMAND, { [name]: value }), place === "here" ? [] : [{ name, known: false }]);
    // Beside the right ones, as it would stand there.
    const right = Object.fromEntries(MEASURED.filter((each) => each.place === "here" && each.value !== null).map((each) => [each.name, each.value!]));
    assert.deepEqual(await seen(LOOK_COMMAND, { ...right, [`${name}_2`]: value ?? "x" }), [{ name: `${name}_2`, known: false }]);
    await Promise.all(wrongFor(measured).map(async (wrong) => assert.deepEqual((await seen(LOOK_COMMAND, { [name]: wrong })).length, 1, JSON.stringify(wrong))));
  });
}
