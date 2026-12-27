// Who made the evidence of a smoke test, and for what. The evidence starts from a SIMULATED smoke test and is made up to look live, in
// memory or in the folder of a test: no cluster was involved. The keys are made here and go with the test.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { digestOf } from "../../src/core/canonical.ts";
import { newKeys, readPrivateKey, readTrustedKey, signed } from "../../src/core/signing.ts";
import { UsageError } from "../../src/core/usage-error.ts";
import { acceptAttested, attest, ATTESTED, OPERATOR, type AttestedFor, type AttestedProof } from "../../src/live/attested.ts";
import { settingsFrom } from "../../src/live/settings.ts";
import { acceptProof, PROOF_LASTS_MS } from "../../src/live/proof.ts";
import { sealSmoke, type SmokeBody } from "../../src/live/smoke.ts";
import { useOnce } from "../../src/live/used-proofs.ts";
import { commandLine, KEY } from "../support/command-line.ts";
import { ROOT, temporary } from "../support/index.ts";
import { simulatedCluster, smokeOn } from "../support/simulated-cluster.ts";

const BUILD = "made-up-for-a-test";
const refused = (why: RegExp) => (error: Error) => error instanceof UsageError && why.test(error.message);

async function made(t: TestContext, apiSha256 = "0".repeat(64)) {
  const { body: simulated } = await smokeOn(await simulatedCluster(t));
  const body: SmokeBody = { ...simulated, cluster: { build: BUILD, live: true }, client: { ...simulated.client, apiSha256 } };
  const directory = await temporary(t);
  const keyAt = (name: string) => {
    const path = join(directory, name);
    const { publicPath } = newKeys(path);
    return { path, publicPath, key: readPrivateKey(path), trusted: readTrustedKey(publicPath) };
  };
  const [mine, other] = [keyAt("mine"), keyAt("other")];
  const now = new Date(Date.parse(body.run.finishedAt) + 1000);
  const wanted = (changes: Partial<AttestedFor> = {}): AttestedFor => ({ apiSha256, image: body.image, now, trusted: mine.trusted, audience: OPERATOR, ...changes });
  return { body, directory, mine, other, now, wanted, evidence: sealSmoke(body) };
}
const copied = (proof: AttestedProof): any => JSON.parse(JSON.stringify(proof));

describe("a signed proof", () => {
  test("vouches for a run when the trusted key signed this very evidence, for this, and it still holds", async (t) => {
    const { evidence, mine, now, wanted } = await made(t);
    const accepted = acceptAttested(copied(attest(evidence, { key: mine.key, now })), wanted());
    assert.deepEqual(accepted, { ...acceptProof(evidence, wanted()), signedBy: accepted.signedBy, once: null });
    assert.match(accepted.signedBy, /^[0-9a-f]{64}$/);
    const once = attest(evidence, { key: mine.key, now, once: true });
    assert.deepEqual(acceptAttested(once, wanted()).once, { nonce: once.attestation.statement.nonce, expires: Date.parse(evidence.body.run.finishedAt) + PROOF_LASTS_MS });
  });

  test("is refused when anything in it was changed, though the evidence alone would still pass", async (t) => {
    const { evidence, body, mine, other, now, wanted } = await made(t);
    const good = attest(evidence, { key: mine.key, now });
    // Whoever can write the file can work its digest out again. That is all that an unsigned proof has to show.
    const forged = sealSmoke({ ...body, run: { ...body.run, id: "smoke-forged" } });
    assert.equal(acceptProof(forged, wanted()).runId, "smoke-forged");
    assert.throws(() => acceptAttested({ ...good, evidence: forged }, wanted()), refused(/its evidence is not the one that was signed/));
    assert.throws(() => acceptAttested(forged, wanted()), refused(/nothing signs it/));
    const { statement } = good.attestation;
    for (const [field, value] of Object.entries(statement)) {
      const altered = copied(good);
      altered.attestation.statement[field] = typeof value === "boolean" ? !value : `${value}0`;
      assert.throws(() => acceptAttested(altered, wanted()), refused(/its signature does not hold/), field);
      // Signed by somebody else, and signed by the right key but for another evidence than the one beside it.
      assert.throws(() => acceptAttested({ evidence, attestation: signed(ATTESTED, altered.attestation.statement, other.key) }, wanted()), refused(/another key/), field);
    }
    for (const field of ["runId", "apiSha256", "build", "image", "imageDigest", "codeSha256", "sdk", "finishedAt"]) {
      assert.throws(() => acceptAttested({ evidence, attestation: signed(ATTESTED, { ...statement, [field]: "another" }, mine.key) }, wanted()), refused(new RegExp(`differ in ${field}`)), field);
    }
    for (const attestation of [null, {}, "signed", { ...good.attestation, signature: "" }, signed("forklab.handover/1", statement, mine.key)]) assert.throws(() => acceptAttested({ evidence, attestation }, wanted()), refused(/not signed|does not hold/));
  });

  test("is good for one key, one address, one image, one user and one day", async (t) => {
    const { evidence, mine, other, now, wanted } = await made(t);
    const proof = attest(evidence, { key: mine.key, now });
    const finished = Date.parse(evidence.body.run.finishedAt);
    for (const [changes, why] of [
      [{ trusted: other.trusted }, /another key/], [{ apiSha256: "1".repeat(64) }, /another VIRTAX_API/], [{ image: "docker.io/library/node:22" }, /made with the image/],
      [{ audience: "tenant ana" }, /for somebody else/], [{ now: new Date(finished + PROOF_LASTS_MS) }, /expired/], [{ now: new Date(now.getTime() - 600_000) }, /in the future/],
    ] as [Partial<AttestedFor>, RegExp][]) assert.throws(() => acceptAttested(proof, wanted(changes)), refused(why), String(why));
    // One tenant's proof is none for another, nor for the operator.
    const anas = attest(evidence, { key: mine.key, now, audience: "tenant ana" });
    assert.doesNotThrow(() => acceptAttested(anas, wanted({ audience: "tenant ana" })));
    for (const audience of ["tenant ben", OPERATOR]) assert.throws(() => acceptAttested(anas, wanted({ audience })), refused(/for somebody else/));
    // Not even the right key can say that it holds for longer, or not say how often.
    const { statement } = proof.attestation;
    for (const [odd, why] of [[{ expiresAt: new Date(finished + 10 * PROOF_LASTS_MS).toISOString() }, /expired/], [{ expiresAt: "never" }, /expired/], [{ issuedAt: "x" }, /expired/], [{ issuedAt: new Date(finished + 3_600_000).toISOString() }, /in the future/], [{ nonce: "1" }, /how often/], [{ once: undefined }, /how often/]] as const) {
      const { once: _, ...rest } = statement;
      const said = "once" in odd ? rest : { ...statement, ...odd };
      assert.throws(() => acceptAttested({ evidence, attestation: signed(ATTESTED, said, mine.key) }, wanted()), refused(why), JSON.stringify(odd));
    }
  });

  test("is not made of evidence that would vouch for nothing", async (t) => {
    const { body, mine, now } = await made(t);
    for (const [what, evidence, why] of [
      ["simulated", sealSmoke({ ...body, cluster: { ...body.cluster, live: false } }), /not made on a live cluster/],
      ["failed", sealSmoke({ ...body, checks: [] }), /did not pass/], ["changed", { ...sealSmoke(body), digest: digestOf("x") }, /changed after/], ["nothing", null, /no evidence/],
      ["other code", sealSmoke({ ...body, client: { ...body.client, codeSha256: "0" } }), /has changed since/], ["old", sealSmoke({ ...body, run: { ...body.run, finishedAt: "2020-01-01T00:00:00.000Z" } }), /24 hours/],
    ] as const) assert.throws(() => attest(evidence, { key: mine.key, now }), refused(why), what);
  });
});

test("a proof that is good for one run is taken once, also when several come with it at the same moment", async (t) => {
  const path = join(await temporary(t), "used.db");
  const code = `import { useOnce } from ${JSON.stringify(join(ROOT, "src/live/used-proofs.ts"))}; try { useOnce(process.argv[1], { nonce: "n".repeat(36), expires: Date.now() + 60000 }); console.log("taken") } catch (error) { console.log(/used before/.test(error.message) ? "refused" : error.stack) }`;
  const said = await Promise.all(Array.from({ length: 6 }, async () => (await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, path])).stdout.trim()));
  assert.deepEqual(said.sort(), ["refused", "refused", "refused", "refused", "refused", "taken"]);
  // Another one is another one, and the first is not forgotten while it could still be used.
  useOnce(path, { nonce: "m".repeat(36), expires: Date.now() + 60_000 });
  assert.throws(() => useOnce(path, { nonce: "n".repeat(36), expires: Date.now() + 60_000 }, Date.now() + 60_000), refused(/used before/));
});

test("on the command line: signed by the operator, believed with their public key, and used once", { timeout: 60_000 }, async (t) => {
  const { cli, faults, calls } = await commandLine(t);
  const { apiSha256 } = settingsFrom({ VIRTAX_API: "127.0.0.1", VIRTAX_PLAINTEXT: "loopback", VIRTAX_API_KEY: KEY });
  const { evidence, directory, mine, other } = await made(t, apiSha256);
  const at = (name: string) => join(directory, name);
  await writeFile(at("smoke.json"), JSON.stringify(evidence));
  const attested = await cli("attest", at("smoke.json"), "--key", mine.path, "--out", at("proof.json"), "--once");
  assert.equal(attested.code, 0, attested.output);
  assert.match(attested.output, /for one run/);
  assert.equal((await stat(at("proof.json"))).mode & 0o777, 0o600);
  assert.ok(!(await readFile(at("proof.json"), "utf8")).includes("PRIVATE"));
  assert.match((await cli("attest", at("smoke.json"), "--key", mine.path, "--out", at("proof.json"))).output, /it is there already/);
  assert.match((await cli("attest", at("smoke.json"), "--key", mine.publicPath, "--out", at("x"))).output, /not for you alone|no private key/);

  const run = async (...args: string[]) => await cli("run", "--provider", "virtax", ...args);
  const asked = () => calls.arrived.filter((name) => name.endsWith(".Create")).length;
  // A run which is let in comes to its first request, and ends there.
  faults.set("Network.Create", { how: "no-route" });
  for (const [args, why] of [
    [["--proof", at("proof.json")], /this proof is signed\. Say whose key you believe/],
    [["--proof", at("proof.json"), "--trust", other.publicPath], /another key than the one that is trusted/],
    [["--proof", at("smoke.json"), "--trust", mine.publicPath], /nothing signs it/],
    [["--proof", at("proof.json"), "--trust", mine.path], /no public key|private/],
  ] as const) {
    const { code, output } = await run(...args);
    assert.deepEqual([code, why.test(output)], [2, true], output);
  }
  await chmod(mine.publicPath, 0o666);
  assert.match((await run("--proof", at("proof.json"), "--trust", mine.publicPath)).output, /others can write to/);
  await chmod(mine.publicPath, 0o644);

  assert.equal(asked(), 0);

  // None of the refusals used it up.
  const first = await run("--proof", at("proof.json"), "--trust", mine.publicPath);
  assert.doesNotMatch(first.output, /used before|NOT SIGNED/);
  assert.match(first.output, /made-up-for-a-test/);
  const before = asked();
  assert.ok(before > 0);
  const second = await run("--proof", at("proof.json"), "--trust", mine.publicPath);
  assert.deepEqual([second.code, /was used before, and it is good for one run\. Nothing was made/.test(second.output), asked()], [2, true, before], second.output);
  // The evidence alone still opens a run for the one operator, who is told what that is worth.
  assert.match((await run("--proof", at("smoke.json"))).output, /NOT SIGNED the proof was checked, and nothing says who made it/);
});
