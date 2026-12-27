// SIMULATED. Machines that are changed after they were started, by somebody with the same key: over real gRPC, on the vendor's
// in-memory control plane, which has no network. What a changed machine could reach, nothing here can tell. It shows that a change
// that the cluster tells of is noticed before the machine is used again, and that what came of it in between is not used either.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import type { Client, OciMachine } from "virtax";
import type { ControlOptions, FakeExec } from "virtax/testing";
import { replay } from "../../src/causal/lab.ts";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { Calls } from "../../src/providers/virtax/calls.ts";
import { formatHostBoundary, hostServicesOn } from "../../src/providers/virtax/cut-off.ts";
import { VirtaxLab } from "../../src/providers/virtax/virtax-lab.ts";
import { VirtaxProvider } from "../../src/providers/virtax/virtax-provider.ts";
import { VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";
import { inventory } from "../support/simulated-cluster.ts";

const COMMAND = ["sleep", "infinity"];
const QUICK = { callMs: 400, waitMs: 5000, retryMs: 0, settleMs: 500 } as const;
const SOON = { timeout: 30_000 };

async function running(t: TestContext, during: (exec: FakeExec) => unknown = () => {}, handlers: ControlOptions["handlers"] = {}) {
  const ran: string[] = [];
  const cluster = await faultyCluster(t, { exec: async (exec) => (ran.push(exec.machine), await during(exec), { output: "well", code: 0 }), handlers });
  const run = new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", runId: "run-1", ...QUICK });
  const source = await run.boot("source", DEFAULT_IMAGE, COMMAND);
  const exec = (machine: OciMachine = source) => run.exec(machine, ["true"], { timeoutMs: 5000 });
  return { ...cluster, run, ran, source, exec };
}
type Running = Awaited<ReturnType<typeof running>>;
const stranger = async (client: Client, network: string) =>
  await client.machine.create({ name: "theirs", from: await client.image.oci(await client.disk.fromImage(DEFAULT_IMAGE, {}, { wait: true })), devices: [client.machine.device.net({ network: network as `net_${string}`, egress: true })] });
const networkOf = ({ devices }: OciMachine) => devices.find((device) => device.kind === "net")!.network;

/** All that somebody with the key can do to a running machine by the documented calls and that would let something in or out, or change what it is. */
const CHANGES: readonly (readonly [what: string, change: (on: Pick<Running, "client" | "fake">, machine: OciMachine) => Promise<unknown>, why: RegExp])[] = [
  ["its egress is opened", ({ client }, machine) => client.machine.setEgress(machine, "eth0", true), /its net device eth0 may send out true/],
  ["its egress is opened to one address", ({ client }, machine) => client.machine.setEgress(machine, "eth0", [{ action: "allow", to: "192.0.2.1/32" }]), /its net device eth0 may send out \[\{/],
  ["it is given a second net", async ({ client }, machine) => client.machine.addNet(machine, { network: (await client.network.create({})).id }), /it has 2 net devices and not one/],
  ["its net is taken away", ({ client }, machine) => client.machine.removeDevice(machine, "eth0"), /the cluster does not list it on its network net_\w+ any more/],
  ["another machine comes onto its network", ({ client }, machine) => stranger(client, networkOf(machine)), /mch_\w+ is on its network, and was not put there by this run/],
  ["a public port leads to it", ({ client }, machine) => client.port.allocate({ range: "public", protocol: "tcp", to: { machine, net: "eth0", port: 8080 } }), /prt_\w+ leads to it from outside/],
  ["an SSH gateway leads to it", ({ client }, machine) => client.gateway.create({ range: "public", to: machine }), /gtw_\w+ leads to it from outside/],
  ["a name on the web leads to it", ({ client }, machine) => client.host.create({ hostname: "app.example.com", to: { machine, port: 8080 }, mode: "http" }), /hst_\w+ leads to it from outside/],
  ["it is given a disk", async ({ client }, machine) => client.machine.addBlock(machine, { disk: await client.disk.create({ size: 1 << 30 }, { wait: true }) }), /somebody has changed its disks/],
  ["its environment is changed, which may hold a secret", ({ client }, machine) => client.machine.setEnv(machine, "API_TOKEN", "canary-of-somebody"), /somebody has changed its environment/],
  ["a guest service is added to it", ({ client }, machine) => client.machine.addService(machine, { service: "metrics" }), /somebody has changed its guest services/],
  ["it is found by another name", ({ client }, machine) => client.machine.setNames(machine, "eth0", ["payments"]), /somebody has changed its net device/],
  ["it is no longer labelled as the run's", ({ client }, machine) => client.machine.update(machine, { labels: { "forklab-run": "another" } }), /it does not carry the labels of the run any more/],
  ["its network is no longer labelled as the run's", ({ client }, machine) => client.network.update(networkOf(machine), { labels: {} }), /its network net_\w+ does not carry the labels of the run any more/],
  ["its network is connected to a fabric", async ({ fake }, machine) => Object.assign(fake.state["networks"].get(networkOf(machine)), { extern: { evpn: { vni: 10042, import: ["65000:1"], export: ["65000:1"], routes: { learned: 0, announced: 0 }, sessions: { up: 0, of: 0 } } } }), /its network is connected to something outside the cluster/],
];

describe("a machine that was changed since it was started", () => {
  for (const [what, change, why] of CHANGES) {
    test(`${what}: it is not captured, and a point that was being made is not used`, SOON, async (t) => {
      const cluster = await running(t);
      const { run, source, calls } = cluster;
      await change(cluster, source);
      await assert.rejects(run.capture(source, "p"), (error: Error) => /^machine source \(mch_\w+\) is not cut off as it should be: /.test(error.message) && why.test(error.message) && !error.message.includes("canary"));
      assert.ok(!calls.arrived.includes("Machine.Capture"));

      // The same while it is being captured. By then it could have taken something in, and every fork would have it.
      const during = await running(t);
      const { waitForReady } = during.client;
      let done = false;
      (during.client as { waitForReady: unknown }).waitForReady = async (...given: Parameters<Client["waitForReady"]>) => {
        const ready = await waitForReady.apply(during.client, given);
        if (!done && "of" in ready) (done = true), await change(during, during.source);
        return ready;
      };
      await assert.rejects(during.run.capture(during.source, "p"), why);
      assert.ok(done && during.calls.arrived.includes("Machine.Capture"));
    });

    test(`${what}: what it answered meanwhile does not count, and it is asked nothing more`, SOON, async (t) => {
      let act = async (): Promise<unknown> => undefined;
      const cluster = await running(t, () => act());
      const { exec, run, ran, source } = cluster;
      assert.equal((await exec()).stdout, "well");
      act = () => change(cluster, source);
      await assert.rejects(exec(), why);
      act = async () => undefined;
      assert.equal(ran.length, 2);
      await assert.rejects(exec(), /Nothing that it holds or says is used any more/);
      await assert.rejects(run.capture(source, "p"), /Nothing that it holds or says is used any more/);
      assert.equal(ran.length, 2, "a command went into it");
    });
  }

  test("is not trusted again when everything is put back", SOON, async (t) => {
    const { client, run, exec, ran, source } = await running(t);
    await client.machine.setEgress(source, "eth0", true);
    await assert.rejects(exec(), /may send out true/);
    await client.machine.setEgress(source, "eth0", false);
    await assert.rejects(exec(), /may send out true/);
    await assert.rejects(run.capture(source, "p"), /may send out true/);
    assert.deepEqual([ran, (await run.cleanup()).left, await inventory(client)], [[], [], []]);
  });

  test("costs its siblings nothing, and a new one of its name starts clean", SOON, async (t) => {
    const { client, run, exec, source } = await running(t);
    const point = await run.capture(source, "p");
    const [one, two] = [await run.fork(point, "one"), await run.fork(point, "two")];
    await client.machine.setEgress(one, "eth0", true);
    await assert.rejects(exec(one), /machine one/);
    assert.deepEqual([(await exec(two)).code, (await exec()).code], [0, 0]);
    assert.deepEqual((await run.release("one")).left, []);
    assert.equal((await exec(await run.fork(point, "one"))).code, 0);
  });

  test("gives a replay no answer, and an experiment no evidence", SOON, async (t) => {
    const { client } = await faultyCluster(t, { exec: () => ({ output: "well", code: 0 }) });
    const lab = new VirtaxLab({ client, cluster: "vendor-fake", image: DEFAULT_IMAGE, runId: "run-1", ...QUICK });
    const branch = await lab.start("one", "app");
    await client.machine.setEgress(branch.id as `mch_${string}`, "eth0", true);
    await assert.rejects(replay(lab, branch, { events: [], patch: null, strict: true, seed: 1 } as never, 5000), /machine one \(mch_\w+\) is not cut off/);
    const provider = new VirtaxProvider({ client, cluster: "vendor-fake", image: DEFAULT_IMAGE, runId: "run-2", ...QUICK });
    const files = new Map([["a.txt", Buffer.from("a")]]);
    const machine = await provider.provision("source", files);
    await provider.evidence(machine);
    await client.machine.setEgress(machine.id as `mch_${string}`, "eth0", true);
    await assert.rejects(provider.evidence(machine), /is not cut off/);
    await assert.rejects(provider.write(machine, files), /is not cut off/);
    for (const each of [lab, provider]) assert.deepEqual((await each.cleanup()).left, []);
  });
});

describe("a machine of which nothing can be shown", () => {
  for (const [method, only] of [["Machine.List", ({ network }: any) => Boolean(network)], ["Network.Get"], ["Port.List"], ["Gateway.List"], ["Host.List"]] as [string, ((request: any) => boolean)?][]) {
    for (const how of ["unheard", "no-route"] as const) {
      test(`since ${method} is ${how === "unheard" ? "not answered" : "refused"}: it is not captured, and what it answers does not count`, SOON, async (t) => {
        const { run, source, exec, faults, calls, client } = await running(t);
        faults.set(method, { how, ...(only === undefined ? {} : { only }) });
        await assert.rejects(run.capture(source, "p"), new RegExp(`source\\.(${method === "Machine.List" ? "network.members" : method.toLowerCase()})`));
        assert.ok(!calls.arrived.includes("Machine.Capture"));
        await assert.rejects(exec(), /source\./);
        // Not known is not broken. Once the cluster answers again, and all is well, so is the machine.
        faults.delete(method);
        assert.equal((await exec()).code, 0);
        assert.deepEqual([(await run.cleanup()).left, await inventory(client)], [[], []]);
      });
    }
  }

  test("since another run started it", SOON, async (t) => {
    const { client, source } = await running(t);
    const other = new VirtaxRun({ client, cluster: "vendor-fake", runId: "run-2", ...QUICK });
    await assert.rejects(other.exec(source, ["true"], { timeoutMs: 5000 }), /is not one that this run started/);
    await assert.rejects(other.capture(source, "p"), /is not one that this run started/);
  });
});

test("a cluster that has no ports, gateways or names yet has none that lead to a machine", SOON, async (t) => {
  const unknown = () => { throw Object.assign(new Error("Not yet implemented"), { code: 12, details: "" }); };
  const { run, source, exec } = await running(t, () => {}, { "Port.List": unknown, "Gateway.List": unknown, "Host.List": unknown });
  assert.equal((await exec()).code, 0);
  await run.capture(source, "p");
});

test("what is not known of the workers is said, with the names of their services and nothing else of them", SOON, async (t) => {
  const services = { host_services: [{ name: "metadata", at: "169.254.169.254", image: "registry.virtax.example/metadata:1", command: [], args: ["--token=canary-in-a-service"], config: JSON.stringify({ key: "canary-in-a-service" }), variables: {} }] };
  const { client, faults } = await faultyCluster(t, { handlers: { "HostService.List": () => services } });
  const calls = new Calls({ callMs: 400, retryMs: 0 });
  const named = await hostServicesOn(client, calls);
  assert.deepEqual(named, ["metadata"]);
  faults.set("HostService.List", { how: "unheard" });
  const unknown = await hostServicesOn(client, calls);
  assert.equal(unknown, null);
  for (const [found, says] of [[named, /names metadata\./], [unknown, /did not say which it has/], [[], /names no such service/]] as const) {
    const text = formatHostBoundary(found);
    assert.match(text, says);
    assert.match(text, /^NOT SHOWN .* no isolation from the host is claimed$/);
    assert.ok(!text.includes("canary"));
  }
});

test("ports, gateways and names that lead elsewhere are nobody's business here, also when the server ignores what it was asked", SOON, async (t) => {
  const { client, fake, run, source, exec } = await running(t);
  const theirs = await stranger(client, (await client.network.create({})).id);
  await client.port.allocate({ range: "public", protocol: "tcp", to: { machine: theirs, net: "net0", port: 80 } });
  await client.gateway.create({ range: "public", to: theirs });
  const { list } = client.port;
  (client.port as { list: unknown }).list = () => list.call(client.port);
  assert.equal(fake.state["ports"].size, 1);
  assert.equal((await exec()).code, 0);
  await run.capture(source, "p");
});

test("what a cluster changes by itself changes nothing: the worker, and what is said of traffic", SOON, async (t) => {
  const { client, run, source, exec } = await running(t);
  await client.machine.move(source, { to: "worker-2" });
  await client.machine.update(source, { tags: ["seen-by-somebody"] });
  assert.equal((await exec()).code, 0);
  await run.boot("neighbour", DEFAULT_IMAGE, COMMAND, { beside: "source" });
  await run.capture(source, "p");
  assert.equal((await exec()).code, 0);
});

test("a point of another run starts nothing, whoever hands it over", SOON, async (t) => {
  const { client, run, source, calls } = await running(t);
  const theirs = await run.capture(source, "p");
  const other = new VirtaxRun({ client, cluster: "vendor-fake", runId: "run-2", ...QUICK });
  const before = calls.arrived.length;
  await assert.rejects(other.fork(theirs, "one"), /does not carry the labels of this run, so no machine is started from it/);
  assert.equal(calls.arrived.length, before, "something was asked for");
});
