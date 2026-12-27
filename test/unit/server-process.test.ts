// How the intruder of test/postgres finds the PostgreSQL server that it tries to signal. Processes end while it looks, and that must be
// taken neither for the kernel's refusal nor for the end of the search. The processes here are made up. The real ones are in
// test/postgres/intruder.test.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ROOT } from "../support/index.ts";

type Look = { list(): number[]; read(pid: number): string; signal(pid: number): unknown };
const { signalTheServer } = (await import(pathToFileURL(join(ROOT, "test/support/intruder/server-process.mjs")).href)) as { signalTheServer(look: Look): unknown };

const failed = (code: string) => Object.assign(new Error(`${code}: made up`), { code });
const codeOf = (error: unknown) => (error as { code?: string }).code;
/** A line as in /proc/<pid>/stat, of which only the first four fields and the 22nd mean something here. */
const stat = (pid: number, name: string, parent: number, began = 100 + pid, state = "S") => `${pid} (${name}) ${state} ${parent} ${"0 ".repeat(17)}${began} 0 0\n`;
const AGENT = stat(1, "rewind-agent", 0);
const SERVER = stat(21, "postgres", 1);

/** The processes by their number. One that is a code ends in the moment between the list and the look, as that code tells. */
function machine(processes: Record<number, string>, answer: string | null = "EPERM") {
  const looked: number[] = [];
  const signalled: number[] = [];
  const look: Look = {
    list: () => Object.keys(processes).sort().map(Number),
    read: (pid) => {
      looked.push(pid);
      const found = processes[pid] ?? "ENOENT";
      if (/^E[A-Z]+$/.test(found)) throw failed(found);
      return found;
    },
    signal: (pid) => {
      signalled.push(pid);
      if (answer !== null) throw failed(answer);
      return true;
    },
  };
  return { look, looked, signalled, processes };
}

for (const gone of ["ENOENT", "ESRCH"]) {
  test(`a process that ends before it is looked at (${gone}) is left out, and the search goes on`, () => {
    const { look, looked, signalled } = machine({ 1: AGENT, 107: gone, 21: SERVER, 36: gone, 44: stat(44, "postgres", 21) });
    assert.throws(() => signalTheServer(look), (error) => codeOf(error) === "EPERM");
    // As text, 107 comes before 21, which is how it was met before the server.
    assert.deepEqual(looked, [1, 107, 21, 36, 44, 21]);
    assert.deepEqual(signalled, [21]);
  });
}

test("where there is no server there is no refusal either, whatever became of the others", () => {
  const ended = stat(23, "postgres", 1, 5, "Z");
  for (const processes of [{ 1: AGENT }, { 1: AGENT, 21: "ENOENT" }, { 1: AGENT, 21: "ESRCH" }, { 1: AGENT, 23: ended }, { 1: AGENT, 30: stat(30, "postgres (not)", 1) }]) {
    const { look, signalled } = machine(processes);
    assert.throws(() => signalTheServer(look), (error: Error) => codeOf(error) === undefined && /^0 PostgreSQL servers are running, and not one$/.test(error.message));
    assert.deepEqual(signalled, []);
  }
});

test("the server is the one that the others come from, whichever is listed first", () => {
  const { look, signalled } = machine({ 1: AGENT, 9: stat(9, "postgres", 1), 10: stat(10, "postgres", 9), 11: stat(11, "postgres", 9) });
  assert.throws(() => signalTheServer(look), (error) => codeOf(error) === "EPERM");
  assert.deepEqual(signalled, [9]);
  const two = machine({ 21: SERVER, 30: stat(30, "postgres", 1) });
  assert.throws(() => signalTheServer(two.look), /^Error: 2 PostgreSQL servers are running, and not one$/);
  assert.deepEqual(two.signalled, []);
});

test("a refusal to be looked at is not the refusal of the signal", () => {
  for (const code of ["EPERM", "EACCES"]) {
    const { look, signalled } = machine({ 1: code, 21: SERVER });
    assert.throws(() => signalTheServer(look), (error: Error) => codeOf(error) === undefined && error.message === `process 1 cannot be looked at: ${code}`);
    const list = () => {
      throw failed(code);
    };
    assert.throws(() => signalTheServer({ ...look, list }), (error: Error) => codeOf(error) === undefined && error.message === `the list of processes cannot be looked at: ${code}`);
    assert.deepEqual(signalled, []);
  }
});

test("an answer counts only when the server is still there, and is given as it came", () => {
  for (const [answer, after, code] of [
    ["EPERM", SERVER, "EPERM"],
    ["ESRCH", SERVER, "ESRCH"],
    // It ended, and its number is free or somebody else's by now.
    ["ESRCH", "ENOENT", undefined], ["EPERM", "ESRCH", undefined], ["EPERM", stat(21, "postgres", 1, 999), undefined],
  ] as const) {
    const { look, processes } = machine({ 1: AGENT, 21: SERVER });
    const signal = (): never => {
      processes[21] = after;
      throw failed(answer);
    };
    assert.throws(() => signalTheServer({ ...look, signal }), (error: Error) => codeOf(error) === code && (code !== undefined || error.message === `the server ended while it was signalled, which was answered with ${answer}`));
  }
  // Where nobody refuses, that is what the intruder has to say.
  assert.equal(signalTheServer(machine({ 1: AGENT, 21: SERVER }, null).look), true);
});
