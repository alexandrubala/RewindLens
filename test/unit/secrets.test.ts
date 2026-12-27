// What is refused before it gets into a machine, whose snapshots would keep it. None of the secrets here ever opened anything.
import assert from "node:assert/strict";
import { test } from "node:test";
import { adapterOf } from "../../src/causal/adapter.ts";
import { assertNoSecret, namesOfSecrets, secretsIn, withoutSecrets } from "../../src/core/secrets.ts";
import { UsageError } from "../../src/core/usage-error.ts";
import { loadCandidates } from "../../src/experiment/candidate.ts";
import { incidentIds, incidentOf } from "../../src/incidents/index.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { assertMayBeCaptured, formatInventory, type Contents } from "../../src/live/capture-policy.ts";
import { ROOT } from "../support/index.ts";

/** Put together here, so that no scanner takes this file for a leak. */
const made = (...parts: string[]) => parts.join("");
const FILLER = "CANARYcanary0123456789CANARYcanary0123456789";
const CANARIES: readonly (readonly [what: RegExp, secret: string])[] = [
  [/private key/, made("-----BEGIN ", "OPENSSH PRIVATE KEY-----")],
  [/private key/, made("-----BEGIN ", "PRIVATE KEY-----")],
  [/AWS/, made("AK", "IA", "CANARYCANARY1234")],
  [/GitHub/, made("gh", "p_", FILLER)],
  [/GitHub/, made("github", "_pat_", FILLER)],
  [/GitLab/, made("gl", "pat-", FILLER)],
  [/Slack/, made("xo", "xb-", "1234567890-canary")],
  [/Stripe/, made("sk", "_live_", FILLER)],
  [/Google/, made("AI", "za", FILLER)],
  [/language model/, made("sk", "-ant-", FILLER)],
  [/npm/, made("np", "m_", FILLER)],
  [/web token/, made("ey", "Jcanarycanary.ey", "Jcanarycanary.canarycanary")],
  [/address with a password/, made("postgres:", "//app:", "canary-password", "@db.internal/orders")],
];

test("each kind of secret is found inside other text, and named without being repeated", () => {
  for (const [what, secret] of CANARIES) {
    const text = `const it = "${secret}";`;
    assert.match(secretsIn(text)[0] ?? "", what);
    assert.throws(() => assertNoSecret("the file app.mjs", text), (error: Error) => error.message.startsWith("the file app.mjs holds what looks like ") && what.test(error.message) && !error.message.includes(secret));
  }
});

test("the key of the cluster is found however it is written", () => {
  const key = "canary/key+with signs";
  for (const form of [key, encodeURIComponent(key), Buffer.from(key).toString("hex"), Buffer.from(`user:${key}`).toString("base64")]) assert.deepEqual(secretsIn(`x ${form} y`, [key]), ["the key of the cluster"], form);
  assert.deepEqual(secretsIn("nothing here", [key]), []);
});

test("a value is refused for its name, at any depth, and a word that only has the name in it is not", () => {
  assert.deepEqual(namesOfSecrets([{ args: { password: "x", apiKey: "x", "x-auth_token": "x", accessToken: "x", clientSecret: "x", db_password: "x" } }]).length, 6);
  assert.deepEqual(namesOfSecrets({ a: [{ b: { cookie: "x" } }] }), ["a[0].b.cookie"]);
  assert.deepEqual(namesOfSecrets({ tokens: 3, secretary: "Ana", keyboard: "x", idempotencyKey: "k-1", key: "k-1", password: "", token: true }), []);
});

test("nothing that came with this repository is taken for a secret", async () => {
  for (const id of incidentIds) {
    const incident = incidentOf(id);
    const { events } = readTrace(tracePath(id));
    const data = { events, warmUp: incident.warmUp, ordinary: incident.ordinary.events, cleanRoom: incident.cleanRoom.events, repairs: incident.interventions };
    assert.deepEqual([secretsIn(JSON.stringify(data)), namesOfSecrets(data), secretsIn(adapterOf(incident).serve(8080, incident.app).join("\n"))], [[], [], []], id);
  }
  for (const { files } of await loadCandidates(`${ROOT}/candidates`)) for (const bytes of files.values()) assert.deepEqual(secretsIn(new TextDecoder().decode(bytes)), []);
});

test("data that nobody declared to be made up takes a word, and a secret is refused in spite of it", () => {
  const allow = { ownAllowed: true, key: "canary-key" };
  const made: Contents = { own: null, parts: [{ what: "the trace", text: "{}", data: {} }] };
  const own: Contents = { ...made, own: "the trace of checkout" };
  assert.equal(assertMayBeCaptured(made, { ...allow, ownAllowed: false }).data, "synthetic");
  assert.throws(() => assertMayBeCaptured(own, { ...allow, ownAllowed: false }), (error) => error instanceof UsageError && /--own-data/.test(error.message));
  assert.equal(assertMayBeCaptured(own, allow).data, "own");
  for (const part of [{ what: "the trace", text: "x canary-key x" }, { what: "the trace", text: "{}", data: { password: "canary-key" } }]) {
    assert.throws(() => assertMayBeCaptured({ ...own, parts: [part] }, allow), (error) => error instanceof UsageError && /^the trace (?:holds|has)/.test(error.message) && !error.message.includes("canary-key"));
  }
});

test("the inventory says what a snapshot holds and until when, and none of the data", () => {
  const inventory = assertMayBeCaptured({ own: "the trace of checkout", parts: [{ what: "the trace", text: "Ana Pop, 4 lamps" }] }, { ownAllowed: true, key: undefined, now: new Date("2026-12-27T10:00:00Z") });
  assert.deepEqual([inventory.expires, inventory.given[0]!.bytes], ["2026-12-28T10:00:00.000Z", 16]);
  assert.match(inventory.holds.join(), /all memory of the machine/);
  const text = formatInventory(inventory);
  assert.match(text, /^CAPTURED .*DATA OF YOUR OWN: the trace/);
  assert.ok(!(text + JSON.stringify(inventory)).includes("Ana"));
});

test("somebody else's words of a failure lose what looks like a secret, and keep all that says what failed", () => {
  for (const [, secret] of CANARIES) {
    const left = withoutSecrets(`the image was not fetched: ${secret} refused, 401`);
    assert.ok(!left.includes(secret), left);
    assert.match(left, /^the image was not fetched: .*\[redacted\].* refused, 401$/);
  }
  for (const [said, left] of [
    ["GET /v2/?token=canary-1&scope=pull answered 403", "GET /v2/?token=[redacted]&scope=pull answered 403"],
    ['{"apiKey": "canary \\" 2", "disk": "dsk_1"}', '{"apiKey": [redacted], "disk": "dsk_1"}'],
    ["Authorization: Bearer canary.3+/=, code no-room", "Authorization: [redacted], code no-room"],
    ["sent Bearer canary-canary to worker-1", "sent Bearer [redacted] to worker-1"],
    ["db_password='canary 4' is wrong", "db_password=[redacted] is wrong"],
  ] as const) assert.equal(withoutSecrets(said), left);
  // Words that the vendor's own refusals are made of.
  for (const plain of [
    "no worker has room for the machine: 3 of 3 workers have too little memory (needs 1073741824, has 52428800)",
    "disk dsk_1 is in use by machine mch_2, key: k-1, attempts=4, tokens: 3",
    "something still refers to a secret in the store",
  ]) assert.equal(withoutSecrets(plain), plain);
});
