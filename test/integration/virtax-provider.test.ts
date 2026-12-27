// The Virtax provider on `virtax/testing`, the vendor's in-memory control plane. This checks that the calls are ones the
// SDK and its protocol take, and in a workable order. There is no KVM, no microVM and no snapshot here: NOT LIVE.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { approval } from "../../src/live/approved.ts";
import { connect, type Client } from "virtax";
import { control, type Control, type FakeEntry, type FakeExec } from "virtax/testing";
import type { FileSet } from "../../src/core/manifest.ts";
import { MockProvider } from "../../src/providers/mock/mock-provider.ts";
import type { ForkProvider } from "../../src/providers/provider.ts";
import { VirtaxProvider } from "../../src/providers/virtax/virtax-provider.ts";
import { altered, experiment, journalOf, temporary } from "../support/index.ts";

const WORKSPACE = "/forklab/";

/** The fake runs no commands, so the test answers `exec` by running them in a throwaway local directory. */
async function runLocally(t: TestContext, exec: FakeExec, files: Map<string, FakeEntry>) {
  assert.equal(exec.cwd, "/forklab");
  const local = await MockProvider.create(await temporary(t));
  const inside: FileSet = new Map(
    [...files].filter(([path, { type }]) => type === "ENTRY_TYPE_FILE" && path.startsWith(WORKSPACE)).map(([path, { bytes }]) => [path.slice(WORKSPACE.length), bytes ?? new Uint8Array()]),
  );
  const machine = await local.provision("inside", inside);
  const ran = await local.exec(machine, { command: exec.command, input: Buffer.from(exec.input).toString("utf8"), timeoutMs: 20_000 });
  const cat = `const fs = await import("node:fs"); for (const p of ["state/shop.json", "state/gateway.json"]) console.log(JSON.stringify([p, fs.readFileSync(p, "utf8")]));`;
  const state = await local.exec(machine, { command: ["node", "--input-type=module", "-e", cat], timeoutMs: 20_000 });
  for (const line of state.stdout.trim().split("\n")) {
    const [path, content] = JSON.parse(line) as [string, string];
    files.set(WORKSPACE + path, { ...files.get(WORKSPACE + path)!, bytes: Buffer.from(content) });
  }
  await local.cleanup();
  return { output: ran.stdout, errors: ran.stderr, code: ran.code ?? 128 };
}

async function cluster(t: TestContext): Promise<{ fake: Control; client: Client }> {
  const fake = await control({ exec: (exec, files) => runLocally(t, exec, files) });
  const client = await connect({ endpoint: "api.virtax.example", apiKey: "not-a-key" });
  t.after(async () => {
    await client.close();
    await fake.close();
  });
  return { fake, client };
}

/** The fake gives a machine made from a point an empty disk. This stands in for the copy a cluster makes. */
function withForkedFiles(provider: ForkProvider, fake: Control): ForkProvider {
  const captured = new Map<string, Map<string, FakeEntry>>();
  return altered(provider, {
    capture: async (machine, name) => {
      const point = await provider.capture(machine, name);
      captured.set(point.id, structuredClone(fake.files(machine.id)));
      return point;
    },
    fork: async (point, name) => {
      const machine = await provider.fork(point, name);
      for (const [path, entry] of structuredClone(captured.get(point.id)!)) fake.files(machine.id).set(path, entry);
      return machine;
    },
  });
}

const provider = (client: Client, runId: string) =>
  new VirtaxProvider({ client, cluster: "vendor-fake", image: "docker.io/library/node:22-alpine", runId, waitMs: 20_000 });

test("the whole experiment runs over the SDK's protocol, labelled as not live", async (t) => {
  const { fake, client } = await cluster(t);
  const { body, cleanup, events } = await experiment(withForkedFiles(provider(client, "run-1"), fake));
  assert.deepEqual(body.problems, []);
  assert.deepEqual(Object.fromEntries(body.candidates.map(({ id, verdict }) => [id, verdict])), {
    "dedupe-by-amount": "regression", "log-only": "not-fixed", "root-cause": "accepted",
  });
  assert.equal(body.provider.live, false);
  assert.match(body.provider.label, /^NOT LIVE/);
  assert.ok(events.every(({ live }) => !live));
  assert.deepEqual(cleanup.left, []);
  // Each of the four branches went with its disk and its network as soon as it was judged.
  const released = events.flatMap((event) => (event.type === "branch.released" ? [[event.branch, event.data.removed.map((id) => id.slice(0, 3)).sort().join(), event.data.left.length]] : []));
  assert.deepEqual(released.sort(), ["control", "dedupe-by-amount", "log-only", "root-cause"].map((branch) => [branch, "dsk,mch,net", 0]));
  // Those, the source and the late fork with theirs, and the point.
  assert.equal(cleanup.removed.length, 6 * 3 + 1);
});

test("no machine is given a way out, forks included", async (t) => {
  const { client } = await cluster(t);
  const virtax = provider(client, "run-2");
  const source = await virtax.provision("source", new Map([["app/deep/er/a.txt", Buffer.from("a")]]));
  const point = await virtax.capture(source, "incident");
  const fork = await virtax.fork(point, "one");
  assert.notEqual(fork.id, source.id);
  assert.deepEqual((await virtax.evidence(source)).entries.map(({ path }) => path), ["app/deep/er/a.txt"]);

  const machines = await client.machine.list();
  assert.equal(machines.length, 2);
  for (const machine of machines) {
    const nets = machine.devices.filter((device) => device.kind === "net");
    assert.deepEqual(nets.map(({ name, egress }) => ({ name, egress })), [{ name: "eth0", egress: false }]);
  }
});

test("cleanup removes everything of its run and nothing of anyone else's", async (t) => {
  const { client } = await cluster(t);
  const theirs = provider(client, "someone-else");
  await theirs.provision("source", new Map());
  const unlabelled = await client.network.create({ name: "not-ours" });
  const inventory = async () => ({
    machines: (await client.machine.list()).map(({ id }) => id).sort(),
    points: (await client.point.list()).map(({ id }) => id).sort(),
    disks: (await client.disk.list()).map(({ id }) => id).sort(),
    networks: (await client.network.list()).map(({ id }) => id).sort(),
  });
  const before = await inventory();
  assert.ok(before.networks.includes(unlabelled.id));

  const ours = provider(client, "run-3");
  const source = await ours.provision("source", new Map());
  await ours.fork(await ours.capture(source, "incident"), "one");
  assert.notDeepEqual(await inventory(), before);
  const receipt = await ours.cleanup();
  assert.deepEqual(receipt.left, []);
  assert.deepEqual(await inventory(), before);
  assert.deepEqual(await ours.cleanup(), { removed: [], left: [] });
});

test("only a provider told that its cluster is real calls itself live", async (t) => {
  const { client } = await cluster(t);
  const real = new VirtaxProvider({ client, cluster: "real", approval, journal: await journalOf(t, "r"), image: "x", runId: "r" });
  assert.equal(real.info.live, true);
  assert.equal(provider(client, "r").info.live, false);
});
