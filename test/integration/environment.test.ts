// SIMULATED. What a machine runs with, against what it was asked for with. The cluster is the vendor's in-memory control plane, and
// here it adds things that nobody asked for, or somebody with the same key does. Every value that must not show is made up.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import type { OciMachine } from "virtax";
import type { Control, FakeRan } from "virtax/testing";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { insideOf, isLook, questionIn, THE_AGENT, type Inside } from "../support/inside.ts";
import { inventory } from "../support/simulated-cluster.ts";

const COMMAND = ["node", "-e", "0"];
const QUICK = { callMs: 500, waitMs: 2000, retryMs: 300, teardownMs: 10_000, settleMs: 300 } as const;
const SOON = { timeout: 60_000 };
const CANARY = "canary-value-that-must-not-show";

async function running(t: TestContext) {
  const ran: string[] = [];
  const cluster = await faultyCluster(t, { exec: ({ machine }) => (ran.push(machine), { output: machine, code: 0 }) });
  return { ...cluster, ran, run: new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", runId: "run-1", ...QUICK }) };
}

/** Changes a machine as the cluster makes it, so that every answer about it says so, the first one included. */
function asMade(fake: Control, change: (machine: any) => void): void {
  const machines: Map<string, any> = fake.state["machines"];
  const { set } = machines;
  machines.set = (id, machine) => (change(machine), set.call(machines, id, machine));
}
/** Its variables as the cluster keeps them. */
const give = (machine: any, env: object) => (machine.inside = { ...machine.inside, environment: { ...machine.inside.environment, env } });
const PATH = "/usr/local/bin:/usr/bin:/bin";

/** Rejects, says why, and never shows the value. */
async function refuses(work: Promise<unknown>, why: RegExp): Promise<void> {
  await assert.rejects(work, (error: Error) => {
    assert.match(error.message, why);
    assert.ok(!error.message.includes(CANARY), "the refusal shows the value");
    return true;
  });
}

describe("a machine that runs with something that nobody asked for", () => {
  test("nothing added, for comparison: with no variables, and with exactly those of its image", SOON, async (t) => {
    const { client, fake, run } = await running(t);
    const plain = await run.boot("plain", DEFAULT_IMAGE, COMMAND);
    asMade(fake, (machine) => give(machine, { PATH: { value: PATH } }));
    const source = await run.boot("source", DEFAULT_IMAGE, COMMAND);
    assert.deepEqual([plain.env, source.env], [{}, { PATH }]);
    const fork = await run.fork(await run.capture(source, "p"), "fork");
    assert.equal((await run.exec(fork, ["whoami"], { timeoutMs: 2000 })).stdout, fork.id);
    assert.deepEqual((await run.cleanup()).left, []);
    assert.deepEqual(await inventory(client), []);
  });

  for (const [what, spoil, why] of [
    ["a variable with the name of a secret", (machine) => give(machine, { DB_PASSWORD: { value: CANARY } }), /was not asked for.*variable DB_PASSWORD/],
    ["a variable with a neutral name, which no filter of secrets can tell", (machine) => give(machine, { REGION: { value: CANARY } }), /was not asked for.*variable REGION/],
    ["a variable of the image with another value", (machine) => give(machine, { PATH: { value: `/${CANARY}:${PATH}` } }), /was not asked for.*variable PATH, with another value than in its image/],
    ["a variable that comes from a store of secrets", (machine) => give(machine, { PATH: { secret: { store: "vault", name: CANARY } } }), /was not asked for.*variable PATH, from a store of secrets/],
    ["a variable whose name cannot be shown", (machine) => give(machine, { [`${CANARY} x`]: { value: "1" } }), /was not asked for.*a variable whose name is not shown/],
    ["another command", (machine) => (machine.inside = { ...machine.inside, run: { ...machine.inside.run, command: ["sh"], args: ["-c", CANARY] } }), /was not asked for.*another command/],
    ["an argument more", (machine) => (machine.inside = { ...machine.inside, run: { ...machine.inside.run, args: [...machine.inside.run.args, CANARY] } }), /was not asked for.*another command/],
    ["another user", (machine) => (machine.inside = { ...machine.inside, run: { ...machine.inside.run, user: CANARY } }), /was not asked for.*another user/],
    ["another directory", (machine) => (machine.inside = { ...machine.inside, run: { ...machine.inside.run, workdir: `/${CANARY}` } }), /was not asked for.*another directory/],
    ["a guest service", (machine) => (machine.inside = { ...machine.inside, services: [{ service: "metrics" }] }), /was not asked for.*1 guest service/],
  ] as [string, (machine: any) => unknown, RegExp][]) {
    test(`${what}: it is not used, and what was made of it goes`, SOON, async (t) => {
      const { client, fake, ran, run } = await running(t);
      asMade(fake, spoil);
      await refuses(run.boot("source", DEFAULT_IMAGE, COMMAND), why);
      assert.deepEqual(ran, [], "a command went into it");
      assert.deepEqual((await run.cleanup()).left, []);
      assert.deepEqual(await inventory(client), []);
    });
  }

  test("a variable that is put in after it was made and before it runs, when nothing has been compared yet", SOON, async (t) => {
    const { fake, ran, run } = await running(t);
    asMade(fake, (machine) => {
      Object.assign(machine, { phase: "PHASE_STOPPED", waiting: "the worker is fetching its disk" });
      setTimeout(() => {
        const kept = fake.state["machines"].get(machine.id);
        give(kept, { REGION: { value: CANARY } });
        Object.assign(kept, { phase: "PHASE_RUNNING", waiting: undefined });
        const told = { at: fake.state["events"].length + 1, machine_phase: { machine: machine.id } };
        fake.state["events"].push(told);
        for (const listener of fake.state["listeners"]) listener(told);
      }, 100);
    });
    await refuses(run.boot("source", DEFAULT_IMAGE, COMMAND), /was not asked for.*variable REGION/);
    assert.deepEqual(ran, []);
    await run.cleanup();
  });

  test("a fork that starts with more than its source had", SOON, async (t) => {
    const { client, fake, ran, run } = await running(t);
    const point = await run.capture(await run.boot("source", DEFAULT_IMAGE, COMMAND), "p");
    asMade(fake, (machine) => void (machine.name === "forklab-two" && give(machine, { REGION: { value: CANARY } })));
    const [one, two] = await Promise.allSettled([run.fork(point, "one"), run.fork(point, "two")]);
    assert.equal(one.status, "fulfilled");
    await refuses(Promise.reject((two as PromiseRejectedResult).reason), /machine two \(mch_\w+\).*was not asked for.*variable REGION/);
    assert.ok(!ran.some((id) => id !== (one as PromiseFulfilledResult<OciMachine>).value.id));
    await run.cleanup();
    assert.deepEqual(await inventory(client), []);
  });
});

/** The SDK does not say of a machine that it takes variables from a store of secrets as a whole. So the cluster says nothing here, and the machine does. */
describe("a variable that only the machine itself tells of", () => {
  async function asking(t: TestContext, insides: (machine: string, nth: number) => Inside | FakeRan) {
    const [looks, others]: [string[], string[]] = [[], []];
    const cluster = await faultyCluster(t, {
      exec: (exec) => {
        if (!isLook(exec)) return others.push(exec.machine), { output: exec.machine, code: 0 };
        looks.push(exec.machine);
        const inside = insides(exec.machine, looks.filter((id) => id === exec.machine).length);
        return "output" in inside ? inside : insideOf(exec, inside as Inside);
      },
    });
    return { ...cluster, looks, others, run: new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", lookInside: true, runId: "run-1", ...QUICK }) };
  }

  test("nothing in it, for comparison: every machine is asked before anything else is, and its source on both sides of a capture", SOON, async (t) => {
    const { client, looks, others, run } = await asking(t, () => ({}));
    const source = await run.boot("source", DEFAULT_IMAGE, COMMAND);
    assert.deepEqual([looks, others], [[source.id], []]);
    const point = await run.capture(source, "p");
    assert.deepEqual(looks, [source.id, source.id, source.id]);
    const fork = await run.fork(point, "fork");
    assert.deepEqual([looks.at(-1), looks.length, others], [fork.id, 4, []]);
    await run.cleanup();
    assert.deepEqual(await inventory(client), []);
  });

  for (const [what, inside, why] of [
    ["seen by a command", { here: ["REGION"] }, /a command in it sees 1 variable that neither its image nor this program gave it: REGION/],
    ["given to its own command alone", { command: ["REGION", "ZONE"] }, /its own command was started with 2 variables that neither.*: REGION, ZONE/],
    ["with a name that is a secret itself", { here: ["AKIAABCDEFGHIJKLMNOP"] }, /1 variable that neither.*: one whose name is not shown/],
    ["its own command is not there", { command: null }, /its own command was not found in it within 5000 ms/],
    ["no answer", { output: CANARY, code: 0 }, /did not say which variables are in it: the answer is not whole/],
    ["an answer to another question", { output: `REWIND-ENVIRONMENT another {"here":{"count":0,"some":[]},"command":{"count":0,"some":[]}}\n`, code: 0 }, /the answer is not whole/],
    ["a program that fails", { output: CANARY, code: 1 }, /did not say which variables are in it: the look ended with code 1/],
  ] as [string, Inside | FakeRan, RegExp][]) {
    test(`${what}: the machine is not used`, SOON, async (t) => {
      const { client, others, run } = await asking(t, () => inside);
      await refuses(run.boot("source", DEFAULT_IMAGE, COMMAND), why);
      assert.deepEqual([others, (await run.cleanup()).left, await inventory(client)], [[], [], []]);
    });
  }

  test("an answer that says less than it counts is none", SOON, async (t) => {
    for (const said of [`{"host":true,"named":true,"here":{"count":3,"some":[]},"command":{"count":0,"some":[]}}`, `{"host":true,"named":true,"here":{"count":0,"some":[]}}`, `{"named":true,"here":{"count":0,"some":[]},"command":{"count":0,"some":[]}}`, `{"host":true,"here":{"count":0,"some":[]},"command":{"count":0,"some":[]}}`, `{"command":null}`, "null", "{"]) {
      const cluster = await faultyCluster(t, { exec: ({ input }) => ({ output: `REWIND-ENVIRONMENT ${JSON.parse(Buffer.from(input).toString("utf8")).nonce} ${said}\n`, code: 0 }) });
      await refuses(new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", lookInside: true, runId: "run-1", ...QUICK }).boot("source", DEFAULT_IMAGE, COMMAND), /the answer is not whole/);
    }
  });

  test("put in since it was started: it is not captured, and a point that was captured meanwhile starts nothing", SOON, async (t) => {
    const before = await asking(t, (_machine, nth) => (nth === 2 ? { here: ["REGION"] } : {}));
    const source = await before.run.boot("source", DEFAULT_IMAGE, COMMAND);
    await refuses(before.run.capture(source, "p"), /a command in it sees 1 variable.*REGION/);
    assert.ok(!before.calls.arrived.includes("Machine.Capture"));

    const after = await asking(t, (_machine, nth) => (nth === 3 ? { here: ["REGION"] } : {}));
    await refuses(after.run.boot("source", DEFAULT_IMAGE, COMMAND).then((machine) => after.run.capture(machine, "p")), /a command in it sees 1 variable.*REGION/);
    const [point] = await after.client.point.list();
    await assert.rejects(after.run.fork(point as never, "fork"), /was not captured here, so nobody can say what its machine was started with/);
    assert.equal((await after.client.machine.list()).length, 1);
    assert.deepEqual((await after.run.cleanup()).left, []);
    assert.deepEqual(await inventory(after.client), []);
  });

  test("LIMIT: put in and taken out again between two looks is not seen, by the cluster's word or the machine's", SOON, async (t) => {
    const { client, run } = await asking(t, () => ({}));
    const source = await run.boot("source", DEFAULT_IMAGE, COMMAND);
    await client.machine.setEnv(source, "REGION", CANARY);
    await client.machine.setEnv(source, "REGION", undefined);
    await run.exec(source, ["whoami"], { timeoutMs: 2000 });
    // While it is in there, it is.
    await client.machine.setEnv(source, "REGION", CANARY);
    await refuses(run.exec(source, ["whoami"], { timeoutMs: 2000 }), /somebody has changed its environment/);
    await run.cleanup();
  });
});

/**
 * As it was measured on Virtax: the kernel of a machine has the machine's name, a fork's too, and the command of a fork goes on with
 * the name of the machine in which it was started. What the cluster calls a machine is read from the cluster here, and not from the run.
 */
describe("the name that a machine has", () => {
  type Called = Pick<Inside, "host" | "startedAs" | "named">;
  async function called(t: TestContext, change: (name: string, called: Called) => Called = (_name, as) => as) {
    const [asked, others]: [Record<string, readonly string[][]>, string[]] = [{}, []];
    const cluster = await faultyCluster(t, {
      exec: (exec) => {
        const { name } = cluster.fake.state.machines.get(exec.machine as never) as { name: string };
        if (!isLook(exec)) return others.push(name), { output: exec.machine, code: 0 };
        const { host, startedAs } = questionIn(exec);
        asked[name] = [...(asked[name] ?? []), [host, startedAs]];
        return insideOf(exec, change(name, { host: name, startedAs: name.includes("-of-") ? `forklab-${name.split("-of-")[1]}` : name }));
      },
    });
    return { ...cluster, asked, others, run: new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", lookInside: true, runId: "run-1", ...QUICK }) };
  }

  test("each is asked for its own, and a fork for that of the machine in which its command was started, however many forks lie between", SOON, async (t) => {
    const { client, asked, run } = await called(t);
    const [one, two] = [await run.boot("one", DEFAULT_IMAGE, COMMAND), await run.boot("two", DEFAULT_IMAGE, COMMAND)];
    const [ofOne, ofTwo] = [await run.capture(one, "p"), await run.capture(two, "q")];
    const fork = await run.fork(ofOne, "a-of-one");
    await run.fork(ofTwo, "a-of-two");
    await run.fork(await run.capture(fork, "r"), "b-of-one");
    const own = (name: string) => ["forklab-" + name, "forklab-" + name];
    assert.deepEqual(asked, {
      "forklab-one": [own("one"), own("one"), own("one")], "forklab-two": [own("two"), own("two"), own("two")],
      "forklab-a-of-one": Array(3).fill(["forklab-a-of-one", "forklab-one"]), "forklab-a-of-two": [["forklab-a-of-two", "forklab-two"]], "forklab-b-of-one": [["forklab-b-of-one", "forklab-one"]],
    });
    assert.deepEqual([(await run.cleanup()).left, await inventory(client)], [[], []]);
  });

  const OWN = /its own command was started with 1 variable that neither.*: HOSTNAME with another value than it should have/;
  const KERNEL = /its kernel has another name than this run gave the machine/;
  for (const [what, where, as, why] of [
    ["the kernel of a source has one that somebody made up", "forklab-one", { host: CANARY }, KERNEL],
    ["the command of a source has one that somebody made up", "forklab-one", { startedAs: CANARY }, OWN],
    ["the command of a fork has one that somebody made up", "forklab-a-of-one", { startedAs: CANARY }, OWN],
    ["the command of a fork has the fork's own", "forklab-a-of-one", { startedAs: "forklab-a-of-one" }, OWN],
    ["the command of a fork has that of another source of this run", "forklab-a-of-one", { startedAs: "forklab-two" }, OWN],
    ["the kernel of a fork has that of its source", "forklab-a-of-one", { host: "forklab-one" }, KERNEL],
    ["the command of a fork has none, or two", "forklab-a-of-one", { named: false }, /its own command was not started with the one name that a machine gives it/],
  ] as [string, string, Called, RegExp][]) {
    test(`${what}: nothing is asked of it, and nothing is made from it`, SOON, async (t) => {
      const { client, others, calls, run } = await called(t, (name, right) => (name === where ? { ...right, ...as } : right));
      const all = async () => {
        const [one] = [await run.boot("one", DEFAULT_IMAGE, COMMAND), await run.boot("two", DEFAULT_IMAGE, COMMAND)];
        return await run.fork(await run.capture(one, "p"), "a-of-one");
      };
      await refuses(all(), why);
      assert.deepEqual([others, calls.arrived.includes("Machine.Capture")], [[], where !== "forklab-one"]);
      assert.deepEqual([(await run.cleanup()).left, await inventory(client)], [[], []]);
    });
  }

  test("it goes by the point that was captured, and one that is said to be another starts nothing. Neither does a machine that the cluster calls something else", SOON, async (t) => {
    const { client, fake, asked, run } = await called(t);
    const [one, two] = [await run.boot("one", DEFAULT_IMAGE, COMMAND), await run.boot("two", DEFAULT_IMAGE, COMMAND)];
    const [ofOne, ofTwo] = [await run.capture(one, "p"), await run.capture(two, "q")];
    // The one with the number of the other, with its name, or said to be of the machine of the other.
    for (const forged of [{ ...ofOne, id: ofTwo.id }, { ...ofOne, name: ofTwo.name }, { ...ofOne, of: ofTwo.of }]) await assert.rejects(run.fork(forged as never, "forged"), /is not any more what this run captured/);
    await run.fork(ofOne, "a-of-one");
    assert.deepEqual(asked["forklab-a-of-one"], [["forklab-a-of-one", "forklab-one"]]);
    asMade(fake, (machine) => (machine.name = "forklab-b-of-two"));
    await refuses(run.fork(ofTwo, "c-of-two"), /is not called what this run asked for/);
    assert.deepEqual([(await run.cleanup()).left, await inventory(client)], [[], []]);
  });

  test("a point of another machine than the one that was captured starts nothing", SOON, async (t) => {
    const { client, run } = await called(t);
    const [one, two] = [await run.boot("one", DEFAULT_IMAGE, COMMAND), await run.boot("two", DEFAULT_IMAGE, COMMAND)];
    const { waitForReady } = client;
    client.waitForReady = (async (...asked: Parameters<typeof waitForReady>) => ({ ...(await waitForReady.apply(client, asked)), of: two.id })) as never;
    await assert.rejects(run.capture(one, "p"), /is not of machine .*, which was captured, so nobody can say what is in it/);
    client.waitForReady = waitForReady;
    const [point] = await client.point.list();
    await assert.rejects(run.fork(point as never, "a-of-one"), /was not captured here/);
    assert.deepEqual([(await run.cleanup()).left, await inventory(client)], [[], []]);
  });
});

/**
 * The agent for PostgreSQL cannot be found by its command once it has its title. So the run keeps which process it was when it was
 * looked at first, and goes by nothing that the machine says later. How a machine finds it is tested in test/postgres/agents-word.test.ts.
 */
describe("the agent for PostgreSQL is one process, from the first look on and in every fork", () => {
  const { adapter, app } = incidentOf("orders");
  const AGENT = adapter!.serve(8080, app);
  async function looking(t: TestContext, change: (name: string, nth: number) => Inside = () => ({})) {
    const [asked, others]: [[name: string, agent: boolean, readyMs: number][], string[]] = [[], []];
    const cluster = await faultyCluster(t, {
      exec: (exec) => {
        const { name } = cluster.fake.state.machines.get(exec.machine as never) as { name: string };
        if (!isLook(exec)) return others.push(name), { output: exec.machine, code: 0 };
        const { agent, readyMs } = questionIn(exec);
        asked.push([name.slice("forklab-".length), agent, readyMs]);
        return insideOf(exec, change(asked.at(-1)![0], asked.filter(([each]) => each === asked.at(-1)![0]).length));
      },
    });
    const run = new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", lookInside: true, runId: "run-1", ...QUICK });
    const all = async (command: readonly string[] = AGENT) => {
      const fork = await run.fork(await run.capture(await run.boot("source", DEFAULT_IMAGE, command), "p"), "a");
      return await run.fork(await run.capture(fork, "q"), "b");
    };
    return { ...cluster, asked, others, run, all };
  }

  test("nothing changed, for comparison: it is given time to start once, and is the same in a fork and in a fork of that", SOON, async (t) => {
    const { client, asked, run, all } = await looking(t);
    await all();
    assert.deepEqual(asked, [["source", true, 45_000], ["source", true, 5000], ["source", true, 5000], ["a", true, 5000], ["a", true, 5000], ["a", true, 5000], ["b", true, 5000]]);
    assert.deepEqual([(await run.cleanup()).left, await inventory(client)], [[], []]);
  });

  const LATER = { pid: THE_AGENT.pid, start: THE_AGENT.start + 1 };
  const ANOTHER = /its own command is another process than the one that was looked at when it was started/;
  for (const [what, where, nth, which, why, captures] of [
    ["another one of the same number, before the capture", "source", 2, LATER, ANOTHER, 0],
    ["another number, before the capture", "source", 2, { ...THE_AGENT, pid: 8 }, ANOTHER, 0],
    ["another one after the capture", "source", 3, LATER, ANOTHER, 1],
    ["another one in a fork", "a", 1, LATER, ANOTHER, 1],
    ["another one in a fork of a fork", "b", 1, LATER, ANOTHER, 2],
    ["an answer that does not say which one it is", "source", 1, null, /the answer is not whole/, 0],
    ["an answer that says something else", "source", 1, { pid: "7", start: null }, /the answer is not whole/, 0],
  ] as [string, string, number, Inside["which"], RegExp, number][]) {
    test(`${what}: the machine is not used`, SOON, async (t) => {
      const { client, others, calls, run, all } = await looking(t, (name, count) => (name === where && count === nth ? { which: which ?? null } : {}));
      await refuses(all(), why);
      assert.deepEqual([others, calls.arrived.filter((call) => call === "Machine.Capture").length], [[], captures]);
      assert.deepEqual([(await run.cleanup()).left, await inventory(client)], [[], []]);
    });
  }

  test("no other command is taken for it, also not one that differs from it in a space, and none has a process to name", SOON, async (t) => {
    const { asked, run } = await looking(t);
    for (const [name, command] of Object.entries({ plain: COMMAND, close: AGENT.with(3, `${AGENT[3]} `), flag: AGENT.with(1, "--input-type=commonjs"), program: AGENT.with(0, "nodejs"), shorter: AGENT.slice(0, 3) })) await run.boot(name, DEFAULT_IMAGE, command);
    assert.deepEqual(asked.map(([name, agent, readyMs]) => [name, agent, readyMs]), ["plain", "close", "flag", "program", "shorter"].map((name) => [name, false, 5000]));
    await run.cleanup();
    const cluster = await faultyCluster(t, { exec: (exec) => { const { output, code } = insideOf(exec) as { output: string; code: number }; return { output: output.replace('"which":null', '"which":{"pid":7,"start":100}'), code }; } });
    const other = new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", lookInside: true, runId: "run-2", ...QUICK });
    await refuses(other.boot("plain", DEFAULT_IMAGE, COMMAND), /the answer is not whole/);
    await other.cleanup();
  });
});
