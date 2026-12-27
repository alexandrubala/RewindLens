// SIMULATED. The moments at which a cluster can cost the most: several forks of one point at once, a wake or a move that fails, a
// machine that is not cut off, and an error in the middle of a run. The cluster is the vendor's in-memory control plane, asked over
// real gRPC. It has no machines, no memory and no network, so nothing here shows that Virtax forks a memory, moves a machine or
// keeps a packet in. It shows what this project asks for, what it makes of each answer, and what it leaves behind.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { VirtaxError, type Client, type OciMachine, type OciPoint } from "virtax";
import { Failed, type Control, type FakeExec } from "virtax/testing";
import { mapLimit } from "../../src/core/pool.ts";
import type { Candidate } from "../../src/experiment/candidate.ts";
import type { Check, Step, Subject } from "../../src/experiment/subject.ts";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { CallFailed, type CallRecord } from "../../src/providers/virtax/calls.ts";
import { VirtaxProvider } from "../../src/providers/virtax/virtax-provider.ts";
import { RUN_LABEL, VirtaxRun, type Resource, type VirtaxRunOptions } from "../../src/providers/virtax/virtax-run.ts";
import { experiment } from "../support/index.ts";
import { faultyCluster, type Fault, type FaultyCluster } from "../support/faulty-cluster.ts";
import { altered } from "../support/simulated-applications.ts";
import { inventory, simulatedCluster, smokeOn } from "../support/simulated-cluster.ts";

const COMMAND = ["sleep", "infinity"];
/** There is time to ask again after a call that had no answer, or that it was asked once would show nothing. */
const QUICK = { callMs: 500, waitMs: 5000, retryMs: 1500, settleMs: 1000, teardownMs: 20_000 } as const;
/** Enough for a slow computer, and far below what a wait that nobody ends would take. */
const SOON = { timeout: 30_000 };

interface Running extends FaultyCluster {
  readonly run: VirtaxRun;
  /** The calls that failed or were asked again. */
  readonly problems: CallRecord[];
  readonly made: Resource[];
  /** The commands that got into a machine. Each is answered with the machine's id, so that a mix-up shows, and `answer x` with x. */
  readonly ran: FakeExec[];
}

async function running(t: TestContext, options: Partial<VirtaxRunOptions> = {}, handlers: NonNullable<Parameters<typeof faultyCluster>[1]>["handlers"] = {}): Promise<Running> {
  const [problems, made, ran]: [CallRecord[], Resource[], FakeExec[]] = [[], [], []];
  const cluster = await faultyCluster(t, { exec: (exec) => (ran.push(exec), { output: exec.command[0] === "answer" ? exec.command[1]! : exec.machine, code: 0 }), handlers });
  const observe = { call: (record: CallRecord) => void problems.push(record), created: (resource: Resource) => void made.push(resource) };
  return { ...cluster, problems, made, ran, run: new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", runId: "run-1", ...QUICK, observe, ...options }) };
}

const captured = async (run: VirtaxRun): Promise<{ source: OciMachine; point: OciPoint }> => {
  const source = await run.boot("source", DEFAULT_IMAGE, COMMAND);
  return { source, point: await run.capture(source, "p") };
};
const netsOf = ({ devices }: OciMachine) => devices.filter((device) => device.kind === "net");
const networkOf = (machine: OciMachine): string => netsOf(machine)[0]!.network;
const diskOf = ({ devices }: OciMachine): string => devices.find((device) => device.kind === "block")!.disk;
const everythingOf = (machine: OciMachine): string[] => [machine.id, diskOf(machine), networkOf(machine)].sort();
const nameIn = (request: any): string => request.described?.name;

/** All that has the label of a run, by its id. */
async function labelled({ machine, point, disk, network }: Client, run: string): Promise<string[]> {
  const by = { labels: { [RUN_LABEL]: run } };
  return (await Promise.all([machine.list(by), point.list(by), disk.list(by), network.list(by)])).flat().map(({ id }) => id);
}

/** That each is the machine it is taken for, runs, and takes a command. */
async function assertAtWork(run: VirtaxRun, machines: readonly OciMachine[]): Promise<void> {
  const answers = await Promise.all(machines.map((machine) => run.exec(machine, ["whoami"], { timeoutMs: 5000 })));
  assert.deepEqual(answers.map(({ code, stdout }) => ({ code, stdout })), machines.map(({ id }) => ({ code: 0, stdout: id })));
}

/** Changes a machine as the cluster makes it, so that every answer about it says so, the first one included. */
function asMade(fake: Control, change: (machine: any) => void): void {
  const machines: Map<string, any> = fake.state["machines"];
  const { set } = machines;
  machines.set = (id, machine) => (change(machine), set.call(machines, id, machine));
}

/** The machine as the cluster keeps it. What is changed there is told to whoever follows its events. */
function change(fake: Control, id: string, changes: object, event: object = { machine_phase: { machine: id } }): void {
  Object.assign(fake.state["machines"].get(id), changes);
  const told = { at: fake.state["events"].length + 1, ...event };
  fake.state["events"].push(told);
  for (const listener of fake.state["listeners"]) listener(told);
}
/** How the cluster refuses a wake or a move, whoever asked for it. */
const noRoom = () => {
  throw new Failed("exhausted", "no worker has room for the machine");
};
const calledOff = (doing: "MOVE" | "START", why: string) => ({ called_off: { doing: `DOING_${doing}`, why, at: { seconds: 1_800_000_000, nanos: 0 } } });

describe("several forks of one point at once", () => {
  test("each gets a machine, a disk and a network of its own, and the point and its source stay as they were", SOON, async (t) => {
    const { client, fake, faults, calls, run } = await running(t);
    const { source, point } = await captured(run);
    const before = await inventory(client);
    const names = Array.from({ length: 8 }, (_, index) => `fork-${index}`);
    let [asked, doneByThen] = [0, -1];
    // Copying takes a while, so that all of them are at it at once. Or this would be a test of one after another.
    faults.set("Disk.Copy", { how: "slow", ms: 150, only: () => (++asked === names.length && (doneByThen = calls.done.filter((name) => name === "Disk.Copy").length), true) });
    const forks = await Promise.all(names.map((name) => run.fork(point, name)));

    assert.deepEqual([asked, doneByThen], [8, 0], "they were not made at the same time");
    assert.deepEqual(forks.map(({ name }) => name), names.map((name) => `forklab-${name}`));
    for (const idOf of [({ id }: OciMachine): string => id, diskOf, networkOf]) assert.equal(new Set([source, ...forks].map(idOf)).size, 9);
    const frozen = point.disks["boot"]!;
    assert.ok(!forks.some((fork) => diskOf(fork) === frozen), "a fork was given the point's own disk");
    const members = await Promise.all(forks.map((fork) => client.network.members(networkOf(fork) as `net_${string}`)));
    assert.deepEqual(members.map((all) => all.map(({ machine }) => machine as string)), forks.map(({ id }) => [id]));
    // Every one was asked for from that point, and from a copy of that point's disk.
    const requests = fake.server.calls as readonly { method: string; request: any }[];
    const starts = requests.filter(({ method, request }) => method === "Machine.Create" && nameIn(request) !== "forklab-source");
    assert.deepEqual(starts.map(({ request }) => request.start.point.point), names.map(() => point.id));
    assert.deepEqual(requests.filter(({ method }) => method === "Disk.Copy").map(({ request }) => request.disk), names.map(() => frozen));

    await assertAtWork(run, [source, ...forks]);
    const now = await inventory(client);
    assert.ok(before.every((id) => now.includes(id)));
    assert.deepEqual([(await client.disk.get(frozen)).frozen, (await client.point.get(point)).ready], [true, true]);
    const { removed, left } = await run.cleanup();
    assert.deepEqual([removed.length, new Set(removed).size, left], [9 * 3 + 1, 9 * 3 + 1, []]);
    assert.deepEqual(await inventory(client), []);
  });

  for (const method of ["Disk.Copy", "Network.Create", "Machine.Create"]) {
    for (const [how, what] of [["no-route", "is refused"], ["unanswered", "is done and has no answer"], ["late", "is done when nobody waits for it any more"]] as const) {
      // What becomes of a machine that comes that late is another matter, and has a test of its own.
      if (method === "Machine.Create" && how === "late") continue;
      test(`one whose ${method} ${what} costs nobody else anything, and can be made again`, SOON, async (t) => {
        const { client, faults, calls, run } = await running(t);
        const { source, point } = await captured(run);
        faults.set(method, { how, ms: 900, times: 1, only: (request) => nameIn(request).startsWith("forklab-two") });
        const asked = () => calls.arrived.filter((name) => name === method).length;
        const before = asked();
        const [one, two, three] = await Promise.allSettled(["one", "two", "three"].map((name) => run.fork(point, name)));
        assert.deepEqual([one!.status, two!.status, three!.status], ["fulfilled", "rejected", "fulfilled"]);
        // Once for each of them. A second call could have made a second one.
        assert.equal(asked() - before, 3);
        const others = [source, (one as PromiseFulfilledResult<OciMachine>).value, (three as PromiseFulfilledResult<OciMachine>).value];
        await assertAtWork(run, others);

        // What was made of it halfway goes, and only that.
        assert.deepEqual((await run.release("two")).left, []);
        const kept = [...others.flatMap(everythingOf), point.id, point.disks["boot"]!].sort();
        assert.deepEqual(await inventory(client), kept);
        const again = await run.fork(point, "two");
        await assertAtWork(run, [...others, again]);
        assert.deepEqual((await run.cleanup()).left, []);
        assert.deepEqual(await inventory(client), []);
      });
    }
  }

  test("one whose machine may still come is not made again under its name, and the run ends saying so", SOON, async (t) => {
    const { client, faults, calls, run } = await running(t);
    const { source, point } = await captured(run);
    faults.set("Machine.Create", { how: "late", ms: 900, times: 1 });
    await assert.rejects(run.fork(point, "one"), /whether it was done is not known/);
    // Its disk and its network are removed before the cluster gets to it, so none is made. Nobody tells the run.
    const receipt = await run.release("one");
    assert.deepEqual([receipt.removed.length, receipt.left.map(({ id }) => id)], [2, ["machine forklab-one"]]);
    assert.match(receipt.left[0]!.why, /it was asked for without an answer.* it may still come/);
    const asked = calls.arrived.filter((name) => name === "Machine.Create").length;
    await assert.rejects(run.fork(point, "one"), /a machine called forklab-one is still there, or may be, so no other is made/);
    assert.equal(calls.arrived.filter((name) => name === "Machine.Create").length, asked);
    await assertAtWork(run, [source, await run.fork(point, "two")]);
    assert.deepEqual((await run.cleanup()).left.map(({ id }) => id), ["machine forklab-one"]);
    assert.deepEqual(await inventory(client), []);
  });

  for (const [refused, slow] of [["Network.Create", "Disk.Copy"], ["Disk.Copy", "Network.Create"]] as const) {
    test(`one whose ${refused} is refused says so once its ${slow} has ended, and not while something of it is still to come`, SOON, async (t) => {
      const { client, faults, calls, run } = await running(t);
      const { source, point } = await captured(run);
      faults.set(refused, { how: "no-route" });
      faults.set(slow, { how: "slow", ms: 250 });
      const before = calls.done.length;
      await assert.rejects(run.fork(point, "one"), /there is nothing at this path/);
      assert.deepEqual(calls.done.slice(before).filter((name) => name === slow), [slow]);
      assert.equal((await run.release("one")).removed.length, 1);
      assert.deepEqual(await inventory(client), [...everythingOf(source), point.id, point.disks["boot"]!].sort());
      await run.cleanup();
      assert.deepEqual(await inventory(client), []);
    });
  }

  test("one that is removed takes nothing from those that are being made at that moment", SOON, async (t) => {
    const { client, faults, run } = await running(t);
    const { source, point } = await captured(run);
    const one = await run.fork(point, "one");
    faults.set("Disk.Copy", { how: "slow", ms: 100 });
    const [gone, two, three] = await Promise.all([run.release("one"), run.fork(point, "two"), run.fork(point, "three")]);
    assert.deepEqual([[...gone.removed].sort(), gone.left], [everythingOf(one), []]);
    await assertAtWork(run, [source, two, three]);
    assert.deepEqual(await inventory(client), [...[source, two, three].flatMap(everythingOf), point.id, point.disks["boot"]!].sort());
    await run.cleanup();
    assert.deepEqual(await inventory(client), []);
  });

  test("they are never more than the run may have, also when one of them fails", SOON, async (t) => {
    const { client, fake, faults, run } = await running(t, { maxMachines: 3, waitMs: 10_000 });
    const { point } = await captured(run);
    const there: number[] = [];
    // Looked at before each is made, so there is room for it in what is counted.
    faults.set("Machine.Create", { how: "no-route", only: (request) => (there.push(fake.state["machines"].size + 1), nameIn(request) === "forklab-fork-2") });
    const names = Array.from({ length: 7 }, (_, index) => `fork-${index}`);
    const ended = await Promise.all(names.map(async (name) => {
      const [made] = await Promise.allSettled([run.fork(point, name).then((fork) => assertAtWork(run, [fork]))]);
      assert.deepEqual((await run.release(name)).left, []);
      return made!.status;
    }));
    assert.deepEqual(ended, names.map((name) => (name === "fork-2" ? "rejected" : "fulfilled")));
    assert.deepEqual([there.length, Math.max(...there)], [7, 3]);
    await run.cleanup();
    assert.deepEqual(await inventory(client), []);
  });

  test("none starts from a point that could not be kept, and what was made for them goes", SOON, async (t) => {
    const { client, fake, faults, calls, run } = await running(t);
    const { point } = await captured(run);
    const lose = () => void Object.assign(fake.state["points"].get(point.id), { failed: "its machine stopped before all of it was in the pool", ready: false });
    // Lost once a disk is being made for one of them, and so after each was looked at.
    faults.set("Disk.Copy", { how: "slow", only: () => (lose(), false) });
    const ended = await Promise.allSettled(["one", "two", "three"].map((name) => run.fork(point, name)));
    for (const each of ended) assert.match(String((each as PromiseRejectedResult).reason), /never becomes ready/);
    // And one that is known to be lost has nothing made for it.
    const copies = calls.arrived.filter((name) => name === "Disk.Copy").length;
    await assert.rejects(run.fork(point, "four"), /can never be used: its machine stopped before all of it was in the pool/);
    assert.equal(calls.arrived.filter((name) => name === "Disk.Copy").length, copies);
    assert.deepEqual((await client.machine.list()).map(({ name }) => name), ["forklab-source"]);
    assert.deepEqual((await run.cleanup()).left, []);
    assert.deepEqual(await inventory(client), []);
  });

  test("a run that is stopped while they are being made waits for what it asked for, and leaves none of it", SOON, async (t) => {
    const stop = new AbortController();
    const { client, faults, calls, run } = await running(t, { signal: stop.signal });
    const { point } = await captured(run);
    let asked = 0;
    faults.set("Machine.Create", { how: "slow", ms: 200, only: () => (++asked === 4 && stop.abort(new Error("Ctrl-C")), true) });
    const ended = await Promise.allSettled(["one", "two", "three", "four"].map((name) => run.fork(point, name)));
    assert.deepEqual(ended.map((each) => String((each as PromiseRejectedResult).reason)), Array(4).fill("Error: Ctrl-C"));
    const { removed, left } = await run.cleanup();
    assert.deepEqual([removed.length, left], [5 * 3 + 1, []]);
    // Longer than any of them could still take.
    await new Promise((later) => setTimeout(later, 300));
    assert.equal(calls.done.filter((name) => name === "Machine.Create").length, 5);
    assert.deepEqual(await inventory(client), []);
  });
});

/**
 * No code of this project wakes or moves a machine. A person with the same cluster can, and so can the cluster for its own sake, so
 * these ask for it as such a person would, by the SDK, and look at what the run makes of a machine to which that happened.
 */
describe("a wake or a move that fails", () => {
  test("is not of this run's making: from its first machine to its last removal it asks for none", SOON, async (t) => {
    const { client, calls, run } = await running(t);
    const { source, point } = await captured(run);
    const forks = await Promise.all(["one", "two"].map((name) => run.fork(point, name)));
    await assertAtWork(run, [source, ...forks]);
    await run.release("one");
    await run.cleanup();
    assert.deepEqual(calls.arrived.filter((name) => /^Machine\.(Wake|Move|Back|Hibernate|Pause|Resume|Start)$/.test(name)), []);
    assert.deepEqual(await inventory(client), []);
  });

  for (const { what, fault, handler, code, outcome, asleep } of [
    { what: "is refused, as when no worker has room", handler: noRoom, code: "no-room", outcome: "refused", asleep: true },
    { what: "is never heard of", fault: { how: "unheard" }, code: "timed-out", outcome: "unknown", asleep: true },
    { what: "is done and has no answer", fault: { how: "unanswered" }, code: "timed-out", outcome: "unknown", asleep: false },
  ] as { what: string; fault?: Fault; handler?: () => never; code: string; outcome: string; asleep: boolean }[]) {
    test(`a wake that ${what} is asked for once, and the machine goes with the others`, SOON, async (t) => {
      const { client, faults, calls, problems, run } = await running(t, {}, handler === undefined ? {} : { "Machine.Wake": handler });
      const { source, point } = await captured(run);
      const [one, two] = await Promise.all([run.fork(point, "one"), run.fork(point, "two")]);
      assert.ok("arrived" in (await client.machine.hibernate(one, { wait: true, signal: AbortSignal.timeout(5000) })));
      if (fault !== undefined) faults.set("Machine.Wake", fault);

      await assert.rejects(run.once("one.machine.wake", () => client.machine.wake(one)), (error: CallFailed) => error instanceof CallFailed && error.record.outcome === outcome && error.record.code === code);
      assert.deepEqual([calls.arrived.filter((name) => name === "Machine.Wake").length, problems.at(-1)!.stage, problems.at(-1)!.attempts], [1, "one.machine.wake", 1]);
      // Only the cluster knows what became of it, so it is asked and not taken for either.
      assert.equal((await client.machine.get(one)).phase, asleep ? "hibernated" : "running");
      if (asleep) await assert.rejects(run.exec(one, ["whoami"], { timeoutMs: 2000 }), /the machine cannot do this in the phase it is in/);
      else await assertAtWork(run, [one]);
      // Nobody else is asleep, and the point still starts machines.
      await assertAtWork(run, [source, two, await run.fork(point, "three")]);

      const { removed, left } = await run.cleanup();
      assert.deepEqual([everythingOf(one).every((id) => removed.includes(id)), left], [true, []]);
      assert.deepEqual(await inventory(client), []);
    });
  }

  test("a wake that is called off leaves the machine asleep, with the cluster's reason, and it is removed asleep", SOON, async (t) => {
    const why = "its memory could not be read from the pool";
    const cluster: Running = await running(t, {}, {
      "Machine.Wake": ({ request }) => (change(cluster.fake, request.machine, calledOff("START", why), { machine_called_off: { machine: request.machine, doing: "DOING_START", why } }), { machine: request.machine, wanted: "PHASE_RUNNING" }),
    });
    const { client, run } = cluster;
    const { point } = await captured(run);
    const [one, two] = await Promise.all([run.fork(point, "one"), run.fork(point, "two")]);
    await client.machine.hibernate(one, { wait: true });
    const arrival = await client.machine.wake(one, { wait: true, signal: AbortSignal.timeout(5000) });
    assert.ok("calledOff" in arrival);
    assert.deepEqual([arrival.doing, arrival.why, arrival.calledOff.phase], ["start", why, "hibernated"]);
    await assertAtWork(run, [two]);
    const receipt = await run.release("one");
    assert.deepEqual([[...receipt.removed].sort(), receipt.left], [everythingOf(one), []]);
    assert.deepEqual((await run.cleanup()).left, []);
    assert.deepEqual(await inventory(client), []);
  });

  for (const { what, fault, handler, code, outcome, on } of [
    { what: "is refused, as when no other worker has room", handler: noRoom, code: "no-room", outcome: "refused", on: "worker-1" },
    { what: "is never heard of", fault: { how: "unheard" }, code: "timed-out", outcome: "unknown", on: "worker-1" },
    { what: "is done and has no answer", fault: { how: "unanswered" }, code: "timed-out", outcome: "unknown", on: "worker-2" },
  ] as { what: string; fault?: Fault; handler?: () => never; code: string; outcome: string; on: string }[]) {
    test(`a move that ${what} is asked for once, and the machine is still the run's to use and to remove`, SOON, async (t) => {
      const { client, faults, calls, run } = await running(t, {}, handler === undefined ? {} : { "Machine.Move": handler });
      const { source, point } = await captured(run);
      const one = await run.fork(point, "one");
      if (fault !== undefined) faults.set("Machine.Move", fault);
      await assert.rejects(run.once("one.machine.move", () => client.machine.move(one)), (error: CallFailed) => error instanceof CallFailed && error.record.outcome === outcome && error.record.code === code);
      assert.equal(calls.arrived.filter((name) => name === "Machine.Move").length, 1);
      assert.equal((await client.machine.get(one)).on, on);

      // On whichever worker it is by now, it is the same machine: it takes commands, can be captured, and that point starts others.
      await assertAtWork(run, [source, one]);
      const later = await run.capture(one, "later");
      await assertAtWork(run, [await run.fork(later, "two"), await run.fork(point, "three")]);
      const { removed, left } = await run.cleanup();
      assert.deepEqual([everythingOf(one).every((id) => removed.includes(id)), left], [true, []]);
      assert.deepEqual(await inventory(client), []);
    });
  }

  test("a move that is called off leaves the machine at work where it was", SOON, async (t) => {
    const why = "the machine writes faster than its memory can be sent";
    const cluster: Running = await running(t, {}, {
      "Machine.Move": ({ request }) => {
        change(cluster.fake, request.machine, { moving: "worker-2" });
        const answer = structuredClone(cluster.fake.state["machines"].get(request.machine));
        setTimeout(() => {
          change(cluster.fake, request.machine, { moving: undefined, ...calledOff("MOVE", why) }, { machine_called_off: { machine: request.machine, doing: "DOING_MOVE", why } });
        }, 50);
        return answer;
      },
    });
    const { client, run } = cluster;
    const { source, point } = await captured(run);
    const one = await run.fork(point, "one");
    const arrival = await client.machine.move(one, { wait: true, signal: AbortSignal.timeout(5000) });
    assert.ok("calledOff" in arrival);
    assert.deepEqual([arrival.doing, arrival.why, arrival.calledOff.phase, arrival.calledOff.on], ["move", why, "running", one.on]);
    await assertAtWork(run, [source, one, await run.fork(await run.capture(one, "later"), "two")]);
    assert.deepEqual((await run.cleanup()).left, []);
    assert.deepEqual(await inventory(client), []);
  });

  test("a machine that runs is used, also when a move of it was called off just before it was looked at", SOON, async (t) => {
    const { client, fake, run } = await running(t);
    asMade(fake, (machine) => Object.assign(machine, calledOff("MOVE", "no other worker has room")));
    const { source, point } = await captured(run);
    await assertAtWork(run, [source, await run.fork(point, "one")]);
    await run.cleanup();
    assert.deepEqual(await inventory(client), []);
  });

  test("a fork whose start is called off is not waited for, says why, and leaves its siblings alone", SOON, async (t) => {
    const { client, fake, run } = await running(t, { waitMs: 20_000 });
    const { source, point } = await captured(run);
    const why = "no worker has a processor of the model that the point was captured on";
    asMade(fake, (machine) => {
      if (machine.name === "forklab-two") Object.assign(machine, { phase: "PHASE_STOPPED", wanted: "PHASE_STOPPED", ...calledOff("START", why) });
    });
    const started = performance.now();
    const [one, two, three] = await Promise.allSettled(["one", "two", "three"].map((name) => run.fork(point, name)));
    assert.ok(performance.now() - started < 10_000, "it was waited for");
    assert.match(String((two as PromiseRejectedResult).reason), new RegExp(`machine two \\(mch_\\w+\\) was called off: ${why}`));
    await assertAtWork(run, [source, (one as PromiseFulfilledResult<OciMachine>).value, (three as PromiseFulfilledResult<OciMachine>).value]);
    const { removed, left } = await run.release("two");
    assert.deepEqual([removed.length, left], [3, []]);
    await run.cleanup();
    assert.deepEqual(await inventory(client), []);
  });

  // The protocol says of a disk that a move did not finish with that it is not copied, nor its machine captured, until the machine was
  // started and stopped once more. Asking again does not help, and doing that to a machine is nothing that a run decides.
  for (const [what, method, act] of [
    ["captured", "Machine.Capture", async (run: VirtaxRun, { source }: { source: OciMachine }) => run.capture(source, "later")],
    ["copied", "Disk.Copy", async (run: VirtaxRun, { point }: { point: OciPoint }) => run.fork(point, "one")],
  ] as const) {
    test(`a disk that a move did not finish with is not ${what}, and that is not asked for again and again`, SOON, async (t) => {
      let unfinished = false;
      const { client, fake, faults, calls, run } = await running(t);
      const both = await captured(run);
      const asked = calls.arrived.filter((name) => name === method).length;
      // The refusal takes the place of the call, as it does where the cluster gives it.
      const { get } = fake.state["disks"] as Map<string, unknown>;
      faults.set(method, { how: "slow", only: () => ((unfinished = true), false) });
      fake.state["disks"].get = (id: string) => {
        if (!unfinished) return get.call(fake.state["disks"], id);
        unfinished = false;
        throw new Failed("conflict", "the disk was let go by a move that did not finish, and its newest writes were never made whole in the pool", { disk: id });
      };
      await assert.rejects(act(run, both), (error: CallFailed) => error instanceof CallFailed && error.record.code === "disk-not-whole" && error.record.outcome === "refused" && error.record.attempts === 1);
      assert.equal(calls.arrived.filter((name) => name === method).length - asked, 1);
      await assertAtWork(run, [both.source]);
      assert.deepEqual((await run.cleanup()).left, []);
      assert.deepEqual(await inventory(client), []);
    });
  }

  test("a machine that hangs in a move and cannot be stopped is reported with all it holds, and the others go", SOON, async (t) => {
    const { client, fake, faults, run } = await running(t, { waitMs: 1000 });
    const { point } = await captured(run);
    const [one, two] = await Promise.all([run.fork(point, "one"), run.fork(point, "two")]);
    change(fake, one.id, { moving: "worker-2" });
    faults.set("Machine.Stop", { how: "unheard", only: (request) => request.machine === one.id });
    const stuck = await run.cleanup();
    assert.deepEqual(stuck.left.map(({ id }) => id).sort(), everythingOf(one));
    // This side's clock and that of gRPC run out at the same moment, and either may be the first to say so.
    assert.match(stuck.left.find(({ id }) => id === one.id)!.why, /it did not stop within 1000 ms|Deadline exceeded/);
    assert.ok(everythingOf(two).every((id) => stuck.removed.includes(id)));
    assert.deepEqual(await inventory(client), everythingOf(one));
    // Once the cluster is done with it, the same cleanup finds it again.
    faults.delete("Machine.Stop");
    const { removed, left } = await run.cleanup();
    assert.deepEqual([[...removed].sort(), left], [everythingOf(one), []]);
    assert.deepEqual(await inventory(client), []);
  });
});

describe("no way out of a machine", () => {
  test("every machine is asked for with one net device that is closed, and nothing is asked for later that could open it", SOON, async (t) => {
    const { client, fake, calls, run } = await running(t);
    const { point } = await captured(run);
    await run.boot("neighbour", DEFAULT_IMAGE, COMMAND, { beside: "source" });
    await Promise.all(["one", "two", "three"].map((name) => run.fork(point, name)));
    const asked = (fake.server.calls as readonly { method: string; request: any }[]).filter(({ method }) => method === "Machine.Create").map(({ request }) => request);
    assert.deepEqual(asked.map(nameIn).sort(), ["neighbour", "one", "source", "three", "two"].map((name) => `forklab-${name}`));
    for (const { devices } of asked) {
      assert.equal(devices.length, 1);
      // As it goes over the wire. Left out, it would mean that everything may go out.
      assert.deepEqual([devices[0].net.name, devices[0].net.egress.everything, devices[0].net.egress.rules ?? null], ["eth0", false, null]);
    }
    for (const machine of await client.machine.list()) assert.deepEqual(netsOf(machine as OciMachine).map(({ egress }) => egress), [false]);
    await run.cleanup();
    // Neither its rules, nor another device, nor a way in from outside, nor a network that is connected to something. Whether somebody
    // else has made such a way is asked, and asking opens nothing.
    assert.deepEqual(calls.arrived.filter((name) => /^Machine\.(Egress|Plug|Names)$|^(Port|Host|Gateway|Range)\.(?!List$)|^Network\.(?!Create|List|Get|Members|Remove)/.test(name)), []);
  });

  test("forks are closed also when somebody has opened the machine that they come from", SOON, async (t) => {
    const { client, run } = await running(t);
    const { source, point } = await captured(run);
    await client.machine.setEgress(source, "eth0", true);
    const forks = await Promise.all(["one", "two", "three"].map((name) => run.fork(point, name)));
    const now = await Promise.all([source, ...forks].map((machine) => client.machine.get(machine)));
    assert.deepEqual(now.map((machine) => netsOf(machine as OciMachine).map(({ egress }) => egress)), [[true], [false], [false], [false]]);
    await run.cleanup();
    assert.deepEqual(await inventory(client), []);
  });

  const nets = (machine: any): any[] => machine.shape.devices.filter((device: any) => device.net);
  for (const [what, spoil, why] of [
    ["may send out everything", (machine) => (nets(machine)[0].net.egress = { everything: true }), /its net device eth0 may send out true/],
    ["may send to one address", (machine) => (nets(machine)[0].net.egress = { rules: { rules: [{ action: "ACTION_ALLOW", to: "192.0.2.1/32" }] } }), /its net device eth0 may send out \[\{.*192\.0\.2\.1/],
    ["has a net device of which nothing is said", (machine) => delete nets(machine)[0].net.egress, /its net device eth0 may send out true/],
    ["has a second net device", (machine) => machine.shape.devices.push({ net: { ...nets(machine)[0].net, name: "eth1", egress: { everything: true } } }), /it has 2 net devices and not one/],
    ["has none, so that nothing is known of it", (machine) => (machine.shape.devices = machine.shape.devices.filter((device: any) => !device.net)), /it has 0 net devices and not one/],
    ["is on the network of its source", (machine, source) => (nets(machine)[0].net.network = source), /it is on the network net_\w+ and not on net_\w+, which was made for it/],
  ] as [string, (machine: any, source: string) => unknown, RegExp][]) {
    test(`a fork that ${what} is not used, and its siblings are`, SOON, async (t) => {
      const { client, fake, ran, run } = await running(t);
      const { source, point } = await captured(run);
      asMade(fake, (machine) => void (machine.name === "forklab-two" && spoil(machine, networkOf(source))));
      const [one, two, three] = await Promise.allSettled(["one", "two", "three"].map((name) => run.fork(point, name)));
      const { message } = (two as PromiseRejectedResult).reason as Error;
      assert.match(message, /^machine two \(mch_\w+\) is not cut off as it should be: /);
      assert.match(message, why);
      const others = [source, (one as PromiseFulfilledResult<OciMachine>).value, (three as PromiseFulfilledResult<OciMachine>).value];
      // Whoever has it on its network could be reached by it, and is not used any more either.
      const reached = (await client.network.members(networkOf(source) as `net_${string}`)).length > 1;
      if (reached) await assert.rejects(run.exec(source, ["whoami"], { timeoutMs: 5000 }), /machine source \(mch_\w+\) is not cut off as it should be: mch_\w+ is on its network, and was not put there by this run/);
      const atWork = reached ? others.slice(1) : others;
      await assertAtWork(run, atWork);
      assert.deepEqual(ran.map(({ machine }) => machine).sort(), atWork.map(({ id }) => id as string).sort(), "a command went into it");
      // Its own network goes, also where the machine was not on it, and never the one of its source.
      const { removed, left } = await run.release("two");
      assert.deepEqual([removed.length, left], [3, []]);
      assert.deepEqual(await inventory(client), [...others.flatMap(everythingOf), point.id, point.disks["boot"]!].sort());
      await run.cleanup();
      assert.deepEqual(await inventory(client), []);
    });
  }

  test("a machine that is made open is refused at once, and not only when it runs", SOON, async (t) => {
    const { client, fake, ran, run } = await running(t);
    asMade(fake, (machine) => {
      nets(machine)[0].net.egress = { everything: true };
      Object.assign(machine, { phase: "PHASE_STOPPED", waiting: "the worker is fetching its disk" });
    });
    await assert.rejects(run.boot("source", DEFAULT_IMAGE, COMMAND), /machine source \(mch_\w+\) is not cut off as it should be: its net device eth0 may send out true/);
    assert.deepEqual([ran, (await run.cleanup()).left], [[], []]);
    assert.deepEqual(await inventory(client), []);
  });

  test("a machine that was closed when it was made and is open once it runs is not used either", SOON, async (t) => {
    const { client, fake, ran, run } = await running(t);
    asMade(fake, (machine) => {
      Object.assign(machine, { phase: "PHASE_STOPPED", waiting: "the worker is fetching its disk" });
      setTimeout(() => {
        nets(machine)[0].net.egress = { everything: true };
        change(fake, machine.id, { phase: "PHASE_RUNNING", waiting: undefined });
      }, 100);
    });
    await assert.rejects(run.boot("source", DEFAULT_IMAGE, COMMAND), /machine source \(mch_\w+\) is not cut off as it should be: its net device eth0 may send out true/);
    assert.deepEqual([ran, (await run.cleanup()).left], [[], []]);
    assert.deepEqual(await inventory(client), []);
  });
});

describe("an error in the middle of a run", () => {
  const FILES = new Map([["app/main.mjs", Buffer.from("export {};\n")]]);
  const step = (id: string): Step => ({
    id, title: id, command: ["node", "app/main.mjs", id], input: () => "",
    judge: (stdout): Check[] => [{ id: "answers", pass: stdout === "well", expected: "well", actual: stdout }],
  });
  /** Small, and without a program: the test answers for it. The repair is told from the others by a file. */
  const subject: Subject = {
    id: "small", synthetic: true, files: FILES, editable: ["app/"], runtimeState: ["state/"], incident: step("incident"),
    oracle: { id: "small", sha256: "0".repeat(64), scenarios: [{ ...step("broken"), kind: "defect" }, { ...step("whole"), kind: "regression" }] },
  };
  const candidate = (id: string): Candidate => ({ id, title: id, hypothesis: id, provenance: { kind: "fixture", note: "made up" }, files: new Map([["app/main.mjs", Buffer.from(`// ${id}\n`)]]) });
  const CANDIDATES = ["one", "two", "three"].map(candidate);

  interface Whole {
    readonly breaks?: (name: string, id: string) => "breaks" | "stops" | undefined;
    readonly faults?: Record<string, Fault>;
    readonly stopped?: AbortController;
    readonly candidates?: readonly Candidate[];
    readonly handlers?: Parameters<typeof running>[2];
    /** Asked before the run begins. */
    readonly started?: (cluster: Running) => void;
    /** Asked once every candidate has a machine and is about to run its first command in it. They all wait until it has ended. */
    readonly allAtWork?: (cluster: Running) => Promise<void>;
  }
  /** A whole experiment, with somebody else's machine beside it. Nothing in the test asks for a cleanup. */
  async function whole(t: TestContext, { breaks, faults = {}, stopped, candidates = CANDIDATES, handlers = {}, started, allAtWork }: Whole = {}) {
    const all = await running(t, {}, handlers);
    started?.(all);
    const { client, fake, made, ...cluster } = all;
    const theirs = new VirtaxRun({ client, cluster: "vendor-fake", runId: "someone-else", ...QUICK });
    const foreign = await theirs.boot("source", DEFAULT_IMAGE, COMMAND);
    const before = await inventory(client);
    // The fake gives a fork an empty disk. A cluster gives it a copy.
    asMade(fake, (machine) => {
      const source = [...fake.state["machines"].values()].find(({ name, labels }: any) => name === "forklab-source" && labels[RUN_LABEL] === "run-1");
      if (source !== undefined) fake.state["files"].set(machine.id, structuredClone(fake.files(source.id)));
    });
    const nameOf = (id: string) => (fake.state["machines"].get(id).name as string).replace("forklab-", "");
    let there = 0;
    let meet!: () => void;
    const met = new Promise<void>((resolve) => (meet = resolve));
    let failed: unknown;
    const inside = altered(client.machine, {
      spawn: async (machine: OciMachine, command: string[], options: object) => {
        if (allAtWork !== undefined && command[2] === "broken" && nameOf(machine.id).startsWith("candidate-")) {
          // What is wrong in there is the test's to say, and no failure of a branch.
          if (++there === candidates.length) await allAtWork(all).catch((error: unknown) => (failed = error)).finally(meet);
          await met;
        }
        const what = breaks?.(nameOf(machine.id), command[2]!);
        if (what === "breaks") throw new VirtaxError({ class: "unavailable", code: "unreachable", machine: machine.id, message: "the machine cannot be reached" });
        if (what === "stops") stopped!.abort(new Error("Ctrl-C"));
        const repaired = Buffer.from(fake.files(machine.id).get("/forklab/app/main.mjs")!.bytes!).toString() !== "export {};\n";
        const well = command[2] !== "broken" || repaired;
        return await client.machine.spawn(machine, ["answer", well ? "well" : "badly"], options);
      },
    });
    for (const [method, fault] of Object.entries(faults)) cluster.faults.set(method, fault);
    const provider = new VirtaxProvider({
      client: altered(client, { machine: inside }), cluster: "vendor-fake", image: DEFAULT_IMAGE, runId: "run-1", ...QUICK,
      observe: { created: (resource) => void made.push(resource) }, ...(stopped === undefined ? {} : { signal: stopped.signal }),
    });
    const ended = await experiment(provider, { subject, candidates, maxParallel: candidates.length, ...(stopped === undefined ? {} : { signal: stopped.signal }) });
    if (failed !== undefined) throw failed;
    return { ...ended, made, client, fake, calls: cluster.calls, before, theirs, foreign };
  }

  test("a run without one, for comparison: it comes to an end and accepts what is right", SOON, async (t) => {
    const { body, cleanup, client, before, made } = await whole(t);
    assert.deepEqual([body.problems, body.outcome, body.accepted], [[], "conclusive", ["one", "two", "three"]]);
    assert.deepEqual([cleanup.left, cleanup.removed.length, made.length], [[], 6 * 3 + 1, 6 * 3 + 1]);
    assert.deepEqual(await inventory(client), before);
  });

  for (const { what, options, problem } of [
    { what: "the source cannot be reached in the middle of a command", options: { breaks: (name) => (name === "source" ? "breaks" : undefined) }, problem: /the machine cannot be reached/ },
    { what: "the point is refused after the source has worked", options: { faults: { "Machine.Capture": { how: "no-route" } } }, problem: /there is nothing at this path/ },
    { what: "the point is made and nobody hears of it", options: { faults: { "Machine.Capture": { how: "unanswered" } } }, problem: /without an answer, so whether it was done is not known/ },
    { what: "the control branch breaks", options: { breaks: (name) => (name === "control" ? "breaks" : undefined) }, problem: /the machine cannot be reached/ },
    { what: "one of three branches that work at the same time breaks in its second command", options: { breaks: (name, id) => (name === "candidate-two" && id === "whole" ? "breaks" : undefined) }, problem: /candidate two: .*the machine cannot be reached/ },
    { what: "one of three branches has no machine", options: { faults: { "Machine.Create": { how: "unanswered", only: (request) => nameIn(request) === "forklab-candidate-two" } } }, problem: /candidate two: .*whether it was done is not known/ },
  ] as { what: string; options: Parameters<typeof whole>[1]; problem: RegExp }[]) {
    test(`${what}: all of the run is removed without being asked, and nothing of anybody else's`, SOON, async (t) => {
      const { body, cleanup, client, before, made } = await whole(t, options);
      assert.match(body.problems.join("\n"), problem);
      assert.deepEqual([body.outcome, body.accepted, body.cleanedUp, cleanup.left], ["inconclusive", [], true, []]);
      assert.deepEqual(await inventory(client), before);
      // The receipt has every single thing that the run was told of.
      assert.deepEqual(made.filter(({ id }) => !cleanup.removed.includes(id)), []);
      assert.ok(made.length >= 3);
    });
  }

  /**
   * All of it at once, on one point. The wake and the move are asked for by somebody else with the same key, by the SDK, since no code of
   * this project asks for either. And they fail here because this control plane is told to refuse them: no machine slept or moved.
   */
  test("five forks of one point at once, of which one is asleep and its wake fails, one is to be moved and is not, and one cannot be reached: the others end, and all of the run goes", SOON, async (t) => {
    const candidates = ["one", "asleep", "to-move", "unreachable", "two"].map(candidate);
    const forks = candidates.map(({ id }) => `forklab-candidate-${id}`);
    const isFork = (request: any) => nameIn(request).startsWith("forklab-candidate-");
    let [copies, doneByThen] = [0, -1];
    let atWork: OciMachine[] = [];
    const [members, refused]: [Record<string, string[]>, Record<string, string>] = [{}, {}];
    const ended = await whole(t, {
      candidates,
      handlers: { "Machine.Wake": noRoom, "Machine.Move": noRoom },
      // Copying takes a while, so that all of them are at it at once.
      started: ({ faults, calls }) => void faults.set("Disk.Copy", { how: "slow", ms: 150, only: (request) => isFork(request) && (++copies === forks.length && (doneByThen = calls.done.filter((name) => name === "Disk.Copy").length), true) }),
      breaks: (name, id) => (name === "candidate-unreachable" && id === "whole" ? "breaks" : undefined),
      allAtWork: async ({ client }) => {
        atWork = (await client.machine.list({ labels: { [RUN_LABEL]: "run-1" } })) as OciMachine[];
        for (const machine of atWork) members[machine.name!] = (await client.network.members(networkOf(machine) as `net_${string}`)).map(({ machine: id }) => id);
        const called = (name: string) => atWork.find((machine) => machine.name === `forklab-candidate-${name}`)!;
        await client.machine.hibernate(called("asleep"), { wait: true, signal: AbortSignal.timeout(5000) });
        await client.machine.wake(called("asleep")).catch((error: VirtaxError) => (refused["wake"] = error.failure.code));
        await client.machine.move(called("to-move")).catch((error: VirtaxError) => (refused["move"] = error.failure.code));
        refused["asleep"] = (await client.machine.get(called("asleep"))).phase;
        refused["to-move"] = (await client.machine.get(called("to-move"))).phase;
      },
    });
    const { body, cleanup, client, fake, before, made, theirs, foreign } = ended;

    assert.deepEqual([copies, doneByThen], [5, 1], "they were not copied at the same time: only the control's copy was to be done by then");
    assert.deepEqual(refused, { wake: "no-room", move: "no-room", asleep: "hibernated", "to-move": "running" });
    // All five and their source were there at the same moment, and share nothing.
    assert.deepEqual(atWork.map(({ name }) => name).sort(), [...forks, "forklab-source"].sort());
    for (const idOf of [({ id }: OciMachine): string => id, diskOf, networkOf]) assert.equal(new Set([foreign, ...atWork].map(idOf)).size, 7);
    assert.deepEqual(members, Object.fromEntries(atWork.map(({ id, name }) => [name, [id]])));

    // Every fork came from the one point and a copy of its one disk: five candidates, the control before them and one look after them. No way out was asked for, by what went over the wire, and none was there.
    const requests = fake.server.calls as readonly { method: string; request: any }[];
    const of = (method: string) => requests.filter((each) => each.method === method).map(({ request }) => request);
    const point = made.find(({ type }) => type === "point")!.id;
    const starts = of("Machine.Create").filter(({ start }) => start.point !== undefined && start.point !== null);
    assert.deepEqual(starts.map(({ start }) => start.point.point), Array(7).fill(point));
    assert.deepEqual(of("Disk.Copy").map(({ disk }) => disk), Array(7).fill(of("Disk.Copy")[0].disk));
    assert.equal(of("Machine.Create").length, 9);
    for (const { devices } of of("Machine.Create")) assert.deepEqual(devices.map(({ net }: any) => [net.egress.everything, net.egress.rules ?? null]), [[false, null]]);
    for (const machine of atWork) assert.deepEqual(netsOf(machine).map(({ egress }) => egress), [false]);

    // The two that could not go on say why, and the other three were judged by both of their commands.
    const verdicts = Object.fromEntries(body.candidates.map(({ id, verdict, scenarios }) => [id, [verdict, scenarios.length]]));
    assert.deepEqual(verdicts, { one: ["accepted", 2], asleep: ["error", 0], "to-move": ["accepted", 2], unreachable: ["error", 0], two: ["accepted", 2] });
    const said = (id: string) => body.candidates.find((each) => each.id === id)!.reasons.join("\n");
    assert.match(said("asleep"), /the machine cannot do this in the phase it is in/);
    assert.match(said("unreachable"), /the machine cannot be reached/);
    assert.deepEqual([body.outcome, body.accepted, body.baseline?.sourceUnchanged, body.baseline?.lateForkMatches], ["inconclusive", [], true, true]);
    // One wake and one move, by the somebody of this test. The run itself has asked for none, nor again for those that failed.
    const count = (method: string) => ended.calls.arrived.filter((name) => name === method).length;
    assert.deepEqual(["Hibernate", "Wake", "Move", "Back", "Pause", "Resume"].map((each) => count(`Machine.${each}`)), [1, 1, 1, 0, 0, 0]);

    // Nobody asked for a cleanup. All of the run is gone, asleep or not, and somebody else's machine takes commands as before.
    assert.deepEqual([body.cleanedUp, cleanup.left, new Set(cleanup.removed).size, made.length], [true, [], 8 * 3 + 1, 8 * 3 + 1]);
    assert.deepEqual(made.filter(({ id }) => !cleanup.removed.includes(id)), []);
    assert.deepEqual([await labelled(client, "run-1"), await inventory(client)], [[], before]);
    assert.deepEqual(before, everythingOf(foreign));
    await assertAtWork(theirs, [foreign]);
  });

  test("a run that is stopped while a branch is at work is removed all the same", SOON, async (t) => {
    const stopped = new AbortController();
    const { body, cleanup, client, before, made } = await whole(t, { stopped, breaks: (name, id) => (name === "candidate-two" && id === "broken" ? "stops" : undefined) });
    assert.match(body.problems.join("\n"), /Ctrl-C|the run was stopped/);
    assert.deepEqual([body.outcome, body.accepted, cleanup.left], ["inconclusive", [], []]);
    assert.deepEqual(made.filter(({ id }) => !cleanup.removed.includes(id)), []);
    assert.deepEqual(await inventory(client), before);
  });

  /** The `nth` call of a method, from 0. The how manyth of all calls it is changes with every run, as things take longer or shorter. */
  interface Call {
    readonly method: string;
    readonly nth: number;
  }
  /**
   * Writes down all that a run asks of the cluster, and spoils one of it: it is refused, or done without a word of it. Which cluster it
   * is was asked before there was a run, and is not counted.
   */
  function spoiled(client: Client, which: Call | null, how: "refused" | "unanswered"): { client: Client; asked: Call[]; was: () => boolean } {
    const asked: Call[] = [];
    let was = false;
    const count = (method: string, work: (...given: unknown[]) => unknown) => (...given: unknown[]) => {
      const nth = asked.filter((each) => each.method === method).length;
      asked.push({ method, nth });
      if (which?.method !== method || which.nth !== nth) return work(...given);
      was = true;
      const failure = how === "refused"
        ? new VirtaxError({ class: "conflict", code: "point-failed", point: "pnt_made_up", why: "made up", message: "it was refused" } as never)
        : new VirtaxError({ class: "unavailable", code: "timed-out", message: "the answer was lost" } as never);
      if (method === "machine.watch") return (async function* () { throw failure; })();
      return how === "refused" ? Promise.reject(failure) : Promise.resolve(work(...given)).then(() => Promise.reject(failure));
    };
    const wrapped = <Target extends object>(target: Target, path: string): Target => new Proxy(target, {
      get(from, key) {
        const value: unknown = Reflect.get(from, key, from);
        if (typeof key !== "string" || ["cluster", "machine.device"].includes(path + key)) return value;
        if (typeof value === "function") return count(path + key, value.bind(from) as never);
        return typeof value === "object" && value !== null && /^(|machine\.)$/.test(path) ? wrapped(value, `${path}${key}.`) : value;
      },
    });
    return { client: wrapped(client, ""), asked, was: () => was };
  }

  /** Bound the lifetime of each simulated HTTP/2 session under parallel load. Every fault is still exercised, with up to six
   * cases in flight on each shared cluster. Four blocks intermittently closed the fake connection under full-suite load. */
  const PARTS = 8;
  for (const how of ["refused", "unanswered"] as const) {
    test(`whichever call of a whole smoke test is ${how}, there is nothing left afterwards that is not in the receipt`, { timeout: 120_000 }, async (t) => {
      let all: readonly Call[] = [];
      await t.test("with none of them spoiled, for comparison", async (t) => {
        const healthy = await simulatedCluster(t);
        const { client, asked } = spoiled(healthy.client, null, how);
        const { body } = await smokeOn({ ...healthy, client });
        assert.deepEqual([body.outcome, body.cleanup.left, await inventory(healthy.client)], ["passed", [], []]);
        all = asked;
      });
      assert.ok(all.length > 60, `${all.length} calls`);

      const seen = new Set<string>();
      for (let part = 0; part < PARTS; part++) await t.test(`part ${part + 1} of ${PARTS} of them`, async (t) => {
        const cluster = await simulatedCluster(t);
        // Several of them beside each other, as different people's would be: each has to do with its own things only.
        await mapLimit(all.filter((_, index) => index % PARTS === part), 6, async (which) => {
          const what = `${which.method}, ${which.nth}`;
          const { client, was } = spoiled(cluster.client, which, how);
          // Numbered, since a run's name is in what the probe writes, and only names of a run's form get into a machine.
          const runs = [`smoke-${all.indexOf(which)}`, `smoke-${all.indexOf(which)}-stranger`];
          const { body } = await smokeOn({ ...cluster, client }, { waitMs: 1000, retryMs: 250, runId: runs[0]! });
          if (was()) seen.add(which.method);
          const there = (await Promise.all(runs.map((run) => labelled(cluster.client, run)))).flat();
          assert.deepEqual(there.filter((id) => !body.cleanup.left.some((left) => left.id === id)), [], `${what}: it is there, and the receipt does not say so`);
          if (body.outcome === "passed") assert.deepEqual([body.error, body.cleanup.left, there], [null, [], []], what);
          // What the receipt says is left can be removed by whoever comes after.
          for (const runId of runs) assert.deepEqual((await new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", runId, ...QUICK }).cleanup()).left, [], what);
        });
        assert.deepEqual(await inventory(cluster.client), []);
      });
      // A later call of a method may not come in every run. The first one does.
      assert.deepEqual([...new Set(all.map(({ method }) => method))].filter((method) => !seen.has(method)), [], "never spoiled");
      for (const method of ["disk.fromImage", "network.create", "machine.create", "machine.watch", "machine.spawn", "machine.capture", "disk.copy", "machine.stop", "machine.remove", "point.remove", "disk.remove", "network.remove"]) assert.ok(seen.has(method), `${method} was never spoiled`);
    });
  }
});
