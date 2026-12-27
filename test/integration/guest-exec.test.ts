// SIMULATED. How a command in a machine ends, and how much of it is believed: over the vendor's protocol, with commands that are
// played by the test. How the agent in a real machine kills a command, nothing here can tell.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { replay } from "../../src/causal/lab.ts";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { problemOf } from "../../src/providers/provider.ts";
import { execInGuest } from "../../src/providers/virtax/guest-exec.ts";
import { following } from "../../src/providers/virtax/transport.ts";
import { VirtaxLab } from "../../src/providers/virtax/virtax-lab.ts";
import { VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";
import { played, type Command, type Player } from "../support/played-commands.ts";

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

/** More than fits on the way to a command that reads none of it. The server here takes 16 pieces ahead, of 1 MiB at most. */
const LONG = "x".repeat(32 * 1024 * 1024);

describe("a command that ends well without having been given its input", () => {
  test("has no result, whatever it wrote", SOON, async (t) => {
    let command!: Command;
    const { exec } = await machineWith(t, { start: (played) => ((command = played).stopReading(), played.output("all done"), void setTimeout(() => played.exit(0), 200)) });
    const began = performance.now();
    await assert.rejects(exec({ timeoutMs: 10_000, input: LONG }), /^Error: a command in machine mch_\w+ has no result: it ended with code 0 before the 33554432 bytes of its input were sent, so it did not do what it was asked$/);
    assert.ok(performance.now() - began < 5000, "it waited for an input that nobody reads");
    assert.ok(!command.given().ended && command.given().bytes < LONG.length);
  });

  test("and at once, while the SDK calls written what it has dropped", SOON, async (t) => {
    const { exec, client, machine } = await machineWith(t, { start: (command) => (command.stopReading(), command.exit(0)) });
    await assert.rejects(exec({ timeoutMs: 10_000, input: LONG }), /before the 33554432 bytes of its input were sent/);
    // This is why its word is not taken: the command is over, and both of these are as good as done.
    const process = await client.machine.spawn(machine, ["true"]);
    await process.exit;
    await process.write("a question");
    await process.end();
  });

  test("and through the whole lab: the replay fails, and is not judged", SOON, async (t) => {
    const { options } = played({ start: (command) => (command.stopReading(), command.output("REWIND-REPLAY"), command.exit(0)) });
    const { client } = await faultyCluster(t, options);
    const lab = new VirtaxLab({ client, cluster: "vendor-fake", image: DEFAULT_IMAGE, runId: "run-1", waitMs: 5000 });
    const branch = await lab.start("one", "app");
    const events = [{ id: LONG }];
    await assert.rejects(replay(lab, branch, { events, patch: null, strict: true, seed: 1 } as never, 10_000), /of its input were sent, so it did not do what it was asked/);
    assert.deepEqual((await lab.cleanup()).left, []);
  });

  test("keeps the reason, where there is one", SOON, async (t) => {
    const { client, machine } = await machineWith(t, { start: (command) => void setTimeout(() => command.exit(0), 100) });
    const spawn = async (...given: Parameters<typeof client.machine.spawn>) => ({ ...(await client.machine.spawn(...given)), write: () => Promise.reject(new Error("broken pipe")) });
    const broken = { machine: { spawn } } as unknown as typeof client;
    await assert.rejects(execInGuest(broken, machine, ["true"], { user: "root", timeoutMs: 5000, input: "a question" }), /it ended with code 0 before the 10 bytes of its input were sent, so it did not do what it was asked: broken pipe$/);
  });
});

describe("a command that was given all of its input", () => {
  test("has the result it says, however long the input is", SOON, async (t) => {
    const { exec } = await machineWith(t, { start: () => {}, allRead: (command) => (command.output(String(command.given().bytes)), command.exit(0)) });
    for (const input of ["a question", LONG]) assert.deepEqual(await exec({ timeoutMs: 10_000, input }), { code: 0, stdout: String(input.length), stderr: "", timedOut: false, signal: null });
  });

  test("and one that has none to be given does not have to wait for it", SOON, async (t) => {
    const { exec } = await machineWith(t, { start: (command) => command.exit(0) });
    for (const input of [undefined, ""]) assert.equal((await exec({ timeoutMs: 5000, ...(input === undefined ? {} : { input }) })).code, 0);
  });

  test("nor does it fail when the word that there is none never gets there", SOON, async (t) => {
    const { client, machine } = await machineWith(t, { start: (command) => void setTimeout(() => command.exit(0), 100) });
    for (const write of [() => new Promise<never>(() => {}), () => Promise.reject(new Error("broken pipe"))]) {
      const spawn = async (...given: Parameters<typeof client.machine.spawn>) => ({ ...(await client.machine.spawn(...given)), write });
      assert.equal((await execInGuest({ machine: { spawn } } as unknown as typeof client, machine, ["true"], { user: "root", timeoutMs: 5000 })).code, 0);
    }
  });
});

/** The SDK of today asks for no end after a call is over. One that did would be believed without this. */
test("an end of the input counts as sent only while the call goes on", () => {
  class InterceptingCall {
    constructor(_: unknown, requester: object) {
      Object.assign(this, requester);
    }
  }
  const call = () => {
    const sent = { whole: false, over: false };
    let listener!: { onReceiveStatus(status: unknown, pass: (status: unknown) => void): void };
    const passed: unknown[] = [];
    const asked = following({ InterceptingCall } as never)(sent)({}, () => ({})) as unknown as { start(...given: unknown[]): void; halfClose(go: () => void): void; cancel(go: () => void): void };
    asked.start({}, {}, (_: unknown, theirs: typeof listener) => (listener = theirs));
    return { sent, passed, asked, status: () => listener.onReceiveStatus("ended", (status) => passed.push(status)) };
  };
  const inTime = call();
  inTime.asked.halfClose(() => inTime.passed.push("end"));
  inTime.status();
  assert.deepEqual([inTime.sent.whole, inTime.passed], [true, ["end", "ended"]]);
  for (const over of ["status", "cancel"] as const) {
    const late = call();
    if (over === "status") late.status();
    else late.asked.cancel(() => late.passed.push("cancelled"));
    late.asked.halfClose(() => late.passed.push("end"));
    // It is passed on all the same, and is no sign that the input arrived.
    assert.deepEqual([late.sent.whole, late.passed.at(-1), late.passed.length], [false, "end", 2], over);
  }
});

describe("a command that does not end well keeps its own word for it, with half its input unsent", () => {
  for (const [how, player, expected] of [
    ["a code", { start: (command) => (command.stopReading(), command.errors("no room"), command.exit(3)) }, { code: 3, stderr: "no room", timedOut: false, signal: null }],
    ["a signal", { start: (command) => (command.stopReading(), command.exit("SEGV")) }, { code: null, timedOut: false, signal: "SEGV" }],
    ["the end of its time", { start: (command) => command.stopReading(), timeIsUp: (command) => command.exit("KILL") }, { code: null, timedOut: true, signal: "KILL" }],
    ["too much output", { start: (command) => (command.stopReading(), command.output(LONG.slice(0, 2000)), command.exit(0)) }, { code: null, tooMuchOutput: 1000 }],
  ] as const satisfies readonly (readonly [string, Player, object])[]) {
    test(how, SOON, async (t) => {
      const { exec } = await machineWith(t, player);
      const ran = await exec({ timeoutMs: 900, input: LONG, ...(how === "too much output" ? { mostBytes: 1000 } : {}) });
      assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, ran[key as keyof typeof ran]])), expected);
    });
  }

  test("a stop", SOON, async (t) => {
    const stop = new AbortController();
    const { exec, told } = await machineWith(t, { start: (command) => command.stopReading() }, stop.signal);
    const running = exec({ timeoutMs: 20_000, input: LONG });
    setTimeout(() => stop.abort(new Error("Ctrl-C")), 100);
    const began = performance.now();
    await assert.rejects(running, /^Error: Ctrl-C$/);
    assert.ok(performance.now() - began < 3000);
    await until(() => told.includes("caller gone"));
  });
});
