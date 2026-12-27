// What may vouch for a checkout run on Virtax. The evidence starts from a SIMULATED smoke test. Where a test needs "live"
// evidence it makes some up on the spot, in memory: no cluster was involved, and none of it is kept.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { approval } from "../../src/live/approved.ts";
import { UsageError } from "../../src/core/usage-error.ts";
import { acceptProof, PROOF_LASTS_MS, sameBuild } from "../../src/live/proof.ts";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { formatSmoke, sealSmoke, type SmokeBody } from "../../src/live/smoke.ts";
import { VirtaxProvider } from "../../src/providers/virtax/virtax-provider.ts";
import { VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { journalOf } from "../support/index.ts";
import { inventory, simulatedCluster, smokeOn } from "../support/simulated-cluster.ts";

const IMAGE = DEFAULT_IMAGE;

async function simulated(t: TestContext): Promise<SmokeBody> {
  const { body } = await smokeOn(await simulatedCluster(t));
  assert.equal(body.outcome, "passed");
  return body;
}

const madeUpLive = (body: SmokeBody): SmokeBody => ({ ...body, cluster: { build: "made-up-build", live: true } });
const wanted = (body: SmokeBody, changes = {}) => ({ apiSha256: body.client.apiSha256, image: IMAGE, now: new Date(body.run.finishedAt), ...changes });

test("a smoke test on the vendor's fake never vouches for a run, however well it went", async (t) => {
  const body = await simulated(t);
  assert.throws(() => acceptProof(sealSmoke(body), wanted(body)), (error) => error instanceof UsageError && /not made on a live cluster/.test(error.message));
});

test("evidence vouches only when it is whole, passed, recent, and made here by this code", async (t) => {
  const body = madeUpLive(await simulated(t));
  const good = sealSmoke(body);
  const proof = acceptProof(good, wanted(body));
  assert.deepEqual(proof, { runId: "smoke-1", digest: good.digest, finishedAt: body.run.finishedAt, build: "made-up-build" });

  const finished = Date.parse(body.run.finishedAt);
  const refused: [string, unknown, RegExp, object?][] = [
    ["nothing", null, /no evidence/],
    ["another file", { digest: "x", body: { schema: "forklab.report/1" } }, /no evidence/],
    ["a smoke test of the earlier kind", sealSmoke({ ...body, schema: "forklab.smoke/1" }), /did not try whether machines reach each other/],
    ["a check of the network that failed", sealSmoke({ ...body, checks: body.checks.map((each) => (each.id === "fork-a-reaches-nobody" ? { ...each, pass: false } : each)) }), /did not pass/],
    ["an edited file", { ...good, body: { ...body, image: "other" } }, /changed after it was written/],
    ["a failed test", sealSmoke({ ...body, outcome: "failed" }), /did not pass/],
    ["a file that only says it passed", sealSmoke({ ...body, checks: [] }), /did not pass/],
    ["a missing check", sealSmoke({ ...body, checks: body.checks.filter(({ id }) => id !== "fork-b-inherits-memory") }), /did not pass/],
    ["a check done twice", sealSmoke({ ...body, checks: [...body.checks, body.checks[0]!] }), /did not pass/],
    ["leftovers", sealSmoke({ ...body, cleanup: { removed: [], left: [{ id: "mch_1", why: "held" }] } }), /did not pass/],
    ["an early end", sealSmoke({ ...body, error: "stopped" }), /did not pass/],
    ["another cluster", good, /another VIRTAX_API/, { apiSha256: "1".repeat(64) }],
    ["another image", good, /made with the image/, { image: "docker.io/library/node:22" }],
    ["another SDK", sealSmoke({ ...body, client: { ...body.client, sdk: "0.0.1" } }), /version 0\.0\.1 of the SDK/],
    ["other code", sealSmoke({ ...body, client: { ...body.client, codeSha256: "0" } }), /has changed since/],
    ["yesterday's test", good, /more than 24 hours old/, { now: new Date(finished + PROOF_LASTS_MS + 1) }],
    ["tomorrow's test", good, /in the future/, { now: new Date(finished - 3_600_000) }],
    ["a tag of which the cluster did not say what it stood for", sealSmoke({ ...body, image: "docker.io/library/node:22", imageDigest: null }), /did not say what docker\.io\/library\/node:22 stood for/, { image: "docker.io/library/node:22" }],
    ["no date", sealSmoke({ ...body, run: { ...body.run, finishedAt: "soon" } }), /more than 24 hours old/],
  ];
  for (const [what, evidence, reason, changes] of refused) {
    assert.throws(() => acceptProof(evidence, wanted(body, changes)), (error) => error instanceof UsageError && reason.test(error.message), what);
  }
  assert.doesNotThrow(() => sameBuild(proof, "made-up-build"));
  assert.throws(() => sameBuild(proof, "newer-build"), /now runs newer-build/);
});

test("a smoke test whose image could be another one tomorrow says so itself", async (t) => {
  const body = await simulated(t);
  assert.doesNotMatch(formatSmoke(sealSmoke(body)), /vouches for no other run/);
  assert.match(formatSmoke(sealSmoke({ ...body, image: "docker.io/library/node:22", imageDigest: null })), /vouches for no other run: a tag can be moved/);
  // A cluster that names the digest is as good as a reference that does.
  const named = sealSmoke(madeUpLive({ ...body, image: "docker.io/library/node:22", imageDigest: `sha256:${"a".repeat(64)}` }));
  assert.equal(acceptProof(named, wanted(body, { image: "docker.io/library/node:22" })).digest, named.digest);
});

test("a configured client is no proof of memory, and a proof does not make a fake live", async (t) => {
  const { client } = await simulatedCluster(t);
  const journal = await journalOf(t, "r");
  const info = (cluster: "real" | "vendor-fake", memoryProven?: boolean) => {
    const { live, capturesMemory } = new VirtaxProvider({ client, image: IMAGE, runId: "r", cluster, approval, journal, ...(memoryProven === undefined ? {} : { memoryProven, provenDigest: null }) }).info;
    return { live, capturesMemory };
  };
  assert.deepEqual(info("real"), { live: true, capturesMemory: false });
  assert.deepEqual(info("real", false), { live: true, capturesMemory: false });
  assert.deepEqual(info("real", true), { live: true, capturesMemory: true });
  assert.deepEqual(info("vendor-fake", true), { live: false, capturesMemory: false });
});

test("cleanup spares what is not the run's, even when the cluster ignores the label it was asked for", async (t) => {
  const { client } = await simulatedCluster(t);
  const command = ["node", "-e", ""];
  await new VirtaxRun({ client, cluster: "vendor-fake", runId: "theirs" }).boot("source", IMAGE, command);
  const before = await inventory(client);
  const everything = <Kind extends "machine" | "point" | "disk" | "network">(kind: Kind) =>
    new Proxy(client[kind], {
      get(from, key) {
        const value: unknown = Reflect.get(from, key, from);
        if (key === "list") return () => (value as () => Promise<unknown>).call(from);
        return typeof value === "function" ? value.bind(from) : value;
      },
    });
  const careless = new Proxy(client, {
    get(from, key) {
      if (key === "machine" || key === "point" || key === "disk" || key === "network") return everything(key);
      const value: unknown = Reflect.get(from, key, from);
      return typeof value === "function" ? value.bind(from) : value;
    },
  });
  const ours = new VirtaxRun({ client: careless, cluster: "vendor-fake", runId: "ours" });
  await ours.boot("source", IMAGE, command);
  const { removed, left } = await ours.cleanup();
  assert.equal(removed.length, 3);
  assert.deepEqual(left, []);
  assert.deepEqual(await inventory(client), before);
});
