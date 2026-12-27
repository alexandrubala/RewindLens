// SIMULATED. How a command in a machine ends, and how much of it is believed: over the vendor's protocol, with commands that are
// played by the test. How the agent in a real machine kills a command, nothing here can tell.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { replay } from "../../src/causal/lab.ts";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { problemOf } from "../../src/providers/provider.ts";
import { execInGuest } from "../../src/providers/virtax/guest-exec.ts";
import { VirtaxLab } from "../../src/providers/virtax/virtax-lab.ts";
import { VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";
import { played, type Player } from "../support/played-commands.ts";

const SOON = { timeout: 30_000 };

async function machineWith(t: TestContext, player: Player, signal?: AbortSignal) {
  const { options, told } = played(player);
  const cluster = await faultyCluster(t, options);
  const run = new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", runId: "run-1", waitMs: 5000, ...(signal === undefined ? {} : { signal }) });
  const machine = await run.boot("source", DEFAULT_IMAGE, ["sleep", "infinity"]);
  const exec = (options: { timeoutMs: number; input?: string; mostBytes?: number; wordMs?: number }) => execInGuest(cluster.client, machine, ["true"], { user: "root", signal, ...options });
  return { ...cluster, told, run, machine, exec };
}
const until = async (what: () => boolean) => {
  for (const end = Date.now() + 5000; !what() && Date.now() < end; ) await new Promise((later) => setTimeout(later, 5));
  assert.ok(what());
};

test("128 is an exit code like any other, at whatever moment it comes", SOON, async (t) => {
  // After the limit and with this code, it used to be taken for a timeout.
  const { run, machine } = await machineWith(t, { start: (command) => void setTimeout(() => (command.output("whole"), command.exit(128)), 1100) });
  const ran = await run.exec(machine, ["true"], { timeoutMs: 1001 });
  assert.deepEqual([ran.code, ran.timedOut, ran.stdout, problemOf(ran, 1001)], [128, false, "whole", "ended with code 128"]);
});

test("a command that ends by a signal of its own did not time out, however late it is", SOON, async (t) => {
  const { exec } = await machineWith(t, { start: (command) => void setTimeout(() => command.exit("SEGV"), 200) });
  const ran = await exec({ timeoutMs: 5000 });
  assert.deepEqual([ran.code, ran.signal, ran.timedOut, problemOf(ran, 5000)], [null, "SEGV", false, "ended with a signal (SEGV)"]);
});

test("a command is ended by the machine when its time is up, and only then it counts as timed out", SOON, async (t) => {
  const { exec, told } = await machineWith(t, { start: (command) => void command.output("half"), timeIsUp: (command) => command.exit("KILL") });
  const began = performance.now();
  const ran = await exec({ timeoutMs: 300, input: "a question" });
  // The machine takes whole seconds.
  assert.ok(performance.now() - began < 2500);
  assert.deepEqual([ran.code, ran.signal, ran.timedOut, ran.stdout, problemOf(ran, 300)], [null, "KILL", true, "half", "gave no answer within 300 ms"]);
  assert.deepEqual(told.slice(0, 2), ["input a question", "end"]);
});

test("the time limit of the machine is in seconds, and never shorter than what was asked for in milliseconds", SOON, async (t) => {
  const given: unknown[] = [];
  const { exec } = await machineWith(t, { start: (command) => (given.push(command.timeout), command.exit(0)) });
  for (const timeoutMs of [100, 1000, 1001, 60_000]) await exec({ timeoutMs });
  assert.deepEqual(given, [1, 1, 2, 60]);
});

test("a command that ends with a code when its time is up keeps its code", SOON, async (t) => {
  const { exec } = await machineWith(t, { start: () => {}, timeIsUp: (command) => (command.output("just in time"), command.exit(0)) });
  const ran = await exec({ timeoutMs: 100 });
  assert.deepEqual([ran.code, ran.timedOut, ran.stdout], [0, false, "just in time"]);
});

test("a command that may still be running has no result, and the machine sees its caller go", SOON, async (t) => {
  const deaf = await machineWith(t, { start: () => {} });
  await assert.rejects(deaf.exec({ timeoutMs: 100, wordMs: 200 }), /has no result: it gave no answer within 100 ms, and the connection to it ended without a word.*Whether it still runs is not known/);
  await until(() => deaf.told.includes("caller gone"));
});

test("the SDK drops a signal that comes after the end of the input, so nothing here relies on one", SOON, async (t) => {
  const { client, machine, told } = await machineWith(t, { start: () => {} });
  const process = await client.machine.spawn(machine, ["true"]);
  await process.signal("INT");
  await until(() => told.includes("signal INT"));
  await process.end();
  await process.signal("KILL");
  await new Promise((later) => setTimeout(later, 200));
  assert.ok(!told.includes("signal KILL"));
  await process.close();
});

test("a connection that ends without a word is no timeout and no answer", SOON, async (t) => {
  const { exec } = await machineWith(t, { start: (command) => (command.output("half an ans"), command.vanish()) });
  await assert.rejects(exec({ timeoutMs: 5000 }), (error: Error) => /has no result: the connection to it ended without a word/.test(error.message) && !error.message.includes("within"));
});

test("a command that never stops writing is left at the limit, and no more than that is kept", SOON, async (t) => {
  let written = 0;
  const chunk = Buffer.alloc(64 * 1024, "x");
  const { exec, told } = await machineWith(t, {
    start: async (command) => {
      while (!command.gone()) {
        written += chunk.byteLength;
        if (command.output(chunk) !== true) await command.drained();
        else await new Promise((later) => setImmediate(later));
      }
    },
  });
  const ran = await exec({ timeoutMs: 20_000, mostBytes: 1024 * 1024 });
  assert.deepEqual([ran.code, ran.timedOut, ran.tooMuchOutput, problemOf(ran, 20_000)], [null, false, 1024 * 1024, "wrote more than 1048576 bytes"]);
  assert.ok(ran.stdout.length <= 1024 * 1024 && ran.stdout.length > 900_000);
  await until(() => told.includes("caller gone"));
  // What was on its way at that moment, and not all that the command could have written in 20 s.
  assert.ok(written < 16 * 1024 * 1024, `${written} bytes were written`);
});

test("a branch that answers with a flood gives no answer, and is removed like any other", SOON, async (t) => {
  const { options } = played({
    start: async (command) => {
      while (!command.gone()) if (command.output(Buffer.alloc(256 * 1024, "x")) !== true) await command.drained();
    },
  });
  const { client } = await faultyCluster(t, options);
  const lab = new VirtaxLab({ client, cluster: "vendor-fake", image: DEFAULT_IMAGE, runId: "run-1", waitMs: 5000 });
  const branch = await lab.start("one", "app");
  await assert.rejects(replay(lab, branch, { events: [], patch: null, strict: true, seed: 1 } as never, 20_000), /the replay in one wrote more than 4194304 bytes/);
  const { removed, left } = await lab.release("one");
  assert.deepEqual([removed.length, left], [3, []]);
});

test("both outputs count towards one limit, and a code does not make a cut answer whole", SOON, async (t) => {
  const { exec } = await machineWith(t, { start: (command) => (command.output("x".repeat(600)), command.errors("y".repeat(600)), command.exit(0)) });
  const ran = await exec({ timeoutMs: 5000, mostBytes: 1000 });
  assert.deepEqual([ran.code, ran.tooMuchOutput, ran.stdout.length + ran.stderr.length], [null, 1000, 600]);
  assert.equal(problemOf(ran, 5000), "wrote more than 1000 bytes");
});

test("a run that is stopped goes away from its commands, and says why it was stopped", SOON, async (t) => {
  const stop = new AbortController();
  const { exec, told } = await machineWith(t, { start: () => {} }, stop.signal);
  const running = exec({ timeoutMs: 20_000 });
  setTimeout(() => stop.abort(new Error("Ctrl-C")), 100);
  await assert.rejects(running, /^Error: Ctrl-C$/);
  await until(() => told.includes("caller gone"));
});

test("a machine that never takes the command does not hold it for longer than the limit", SOON, async (t) => {
  const { exec, faults } = await machineWith(t, { start: () => {} });
  faults.set("Inside.Exec", { how: "unheard" });
  const began = performance.now();
  await assert.rejects(exec({ timeoutMs: 200, wordMs: 100 }), /has no result: it gave no answer within 200 ms/);
  assert.ok(performance.now() - began < 2500);
});
