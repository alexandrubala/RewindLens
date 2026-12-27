// SIMULATED. What a machine runs with, against what it was asked for with. The cluster is the vendor's in-memory control plane, and
// here it adds things that nobody asked for, or somebody with the same key does. Every value that must not show is made up.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import type { OciMachine } from "virtax";
import type { Control, FakeRan } from "virtax/testing";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";
import { insideOf, isLook, type Inside } from "../support/inside.ts";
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
    for (const said of [`{"here":{"count":3,"some":[]},"command":{"count":0,"some":[]}}`, `{"here":{"count":0,"some":[]}}`, `{"command":null}`, "null", "{"]) {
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
