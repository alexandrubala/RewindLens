// What is refused before it gets into a machine, whose snapshots would keep it. None of the secrets here ever opened anything.
import assert from "node:assert/strict";
import { test } from "node:test";
import { adapterOf } from "../../src/causal/adapter.ts";
import { assertNoSecret, isKeptForSecrets, namesOfSecrets, secretIn, secretInWords, secretsIn, withoutSecrets } from "../../src/core/secrets.ts";
import { UsageError } from "../../src/core/usage-error.ts";
import { loadCandidates } from "../../src/experiment/candidate.ts";
import { incidentIds, incidentOf } from "../../src/incidents/index.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { assertMayBeCaptured, formatInventory, preflight, type Contents } from "../../src/live/capture-policy.ts";
import { DEFAULT_IMAGE, GUEST_IMAGE, imageKindOf } from "../../src/live/images.ts";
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

test("data that nobody declared to be made up is refused and no word helps, and a secret is named before that", () => {
  const allow = { key: "canary-key" };
  const made: Contents = { own: null, parts: [{ what: "the trace", text: "{}", data: {} }] };
  const own: Contents = { ...made, own: "the trace of checkout" };
  assert.equal(assertMayBeCaptured(made, allow).data, "declared-synthetic");
  assert.throws(() => assertMayBeCaptured(own, allow), (error) => error instanceof UsageError && /nobody has declared[^]*--own-data does not change that/.test(error.message));
  for (const part of [{ what: "the trace", text: "x canary-key x" }, { what: "the trace", text: "{}", data: { password: "canary-key" } }]) {
    assert.throws(() => assertMayBeCaptured({ ...own, parts: [part] }, allow), (error) => error instanceof UsageError && /^the trace (?:holds|has)/.test(error.message) && !error.message.includes("canary-key"));
  }
});

test("the inventory says what a snapshot holds and until when, and none of the data", () => {
  const inventory = assertMayBeCaptured({ own: null, parts: [{ what: "the trace", text: "Ana Pop, 4 lamps" }] }, { key: undefined, now: new Date("2026-12-27T10:00:00Z") });
  assert.deepEqual([inventory.expires, inventory.given[0]!.bytes], ["2026-12-28T10:00:00.000Z", 16]);
  assert.match(inventory.holds.join(), /all memory of the machine/);
  const text = formatInventory(inventory);
  assert.match(text, /^CAPTURED .*made-up data of this repository, each part by the digest it was read with: the trace/);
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

/** Made up, and like no known form of a key. All that gives it away is the name beside it. */
const WORD = "synthetic-demo-credential";
const refusedAs = (text: string, why: RegExp, label = text) => {
  const said = secretIn(text);
  assert.match(said ?? "accepted", why, label);
  assert.ok(!said!.includes(WORD), label);
};

test("a value is found by its name in a raw text, however the text is written", () => {
  for (const [text, name] of [
    [`DB_PASSWORD=${WORD}`, "DB_PASSWORD"],
    [`# for the shop\nPORT=8080\nexport DB_PASSWORD=${WORD}\n`, "DB_PASSWORD"],
    [`PORT=8080\r\nDB_PASSWORD="${WORD}"\r\n`, "DB_PASSWORD"],
    ["DB_PASSWORD=123456", "DB_PASSWORD"],
    [`DB_PASSWORD=\${DB_PASSWORD:-${WORD}}`, "DB_PASSWORD"],
    [`services:\n  db:\n    environment:\n      - POSTGRES_PASSWORD=${WORD}`, "POSTGRES_PASSWORD"],
    [`db:\n  password: ${WORD}\n`, "password"],
    [`[db]\npassword = ${WORD}\n`, "password"],
    [`spring.datasource.password=${WORD}`, "spring.datasource.password"],
    [`//registry.example/:_authToken=${WORD}`, "_authToken"],
    [`Server=db;User Id=app;Password=${WORD};`, "Password"],
    [`host=db user=app password=${WORD} dbname=orders`, "password"],
    [`- name: DB_PASSWORD\n  value: ${WORD}\n`, "DB_PASSWORD"],
    [`FROM node\nENV DB_PASSWORD ${WORD}\n`, "DB_PASSWORD"],
    [`MYSQL_PWD=${WORD}`, "MYSQL_PWD"],
    [`DB_PASSWORD_PROD=${WORD}\n`, "DB_PASSWORD_PROD"],
    [`<server><id>a</id><password>${WORD}</password></server>`, "password"],
    [`GET / HTTP/1.1\nX-Api-Key: ${WORD}`, "X-Api-Key"],
    [`{"apiKey":"${WORD}"}`, "apiKey"],
    [`{ "a": [ { "client_secret": "${WORD}" } ] }`, "a\\[0\\]\\.client_secret"],
    // Written with an escape, given twice so that only the first counts here and not to a parser, and not quite JSON.
    [`{"api\\u004bey":"${WORD}"}`, "apiKey"],
    [`{"apiKey":"${WORD}","apiKey":""}`, "apiKey"],
    [`{ apiKey: '${WORD}', }`, "apiKey"],
    [`{"at":1}\n{"at":2,"token":"${WORD}"}`, "token"],
    [`{"env":[{"name":"DB_PASSWORD","value":"${WORD}"}]}`, "env\\[0\\]\\.value"],
    [`{"password":["${WORD}"]}`, "password"],
  ] as const) refusedAs(text, new RegExp(`^has a value under the name ${name}$`));
});

test("an address, a head of a request and a login are found in a raw text", () => {
  for (const [text, why] of [
    [`redis://:${WORD}@cache/0`, /an address with a password/],
    [`{"url":"postgres:\\/\\/app:${WORD}@db\\/orders"}`, /an address with a password/],
    [`https://api.example/v1?access_token=${WORD}&page=2`, /under the name access_token/],
    [`Authorization: Bearer ${WORD}`, /bearer token/],
    ["Authorization: Basic c3ludGg6ZGVtbw==", /under the name Authorization/],
    [`fetch(url, { headers: { "authorization": "Basic c3ludGg6ZGVtbw==" } });`, /under the name authorization/],
    [`curl -H 'Authorization: Token ${WORD}' https://api.example`, /under the name Authorization/],
    [`machine api.example login app password ${WORD}`, /a login of a \.netrc file/],
    [`create role app login password '${WORD}';`, /under the name password/],
    [`alter user app identified by '${WORD}'`, /under the name identified by/],
  ] as const) refusedAs(text, why);
});

test("code that holds a value is refused, and code that speaks of one is not", () => {
  for (const text of [
    `const dbPassword = "${WORD}";`, `const token: string = '${WORD}';`, `export const settings = { apiKey: \`${WORD}\` };`, `config["password"] = "${WORD}";`, `$password = '${WORD}';`, `['password' => '${WORD}']`,
    `const password = process.env.DB_PASSWORD ?? "${WORD}";`, `const ran = spawn("sh", ["-c", "PGPASSWORD=${WORD} psql"]);`, `const text = "{\\"apiKey\\":\\"${WORD}\\"}";`,
  ]) refusedAs(text, /^has a value under the name /);
  for (const text of [
    "const password = process.env.DB_PASSWORD;", "const token = await globalThis.rewindSecret;", "interface User {\n  password: string;\n  token?: string;\n}", "function login(user, password) {\n  return check(user, password);\n}",
    "const headers = { authorization: `Bearer ${token}` };", "const url = `/v1?token=${encodeURIComponent(token)}`;", 'const kind = is ? token : "none";', 'return pass ? "pass" : "FAIL";', "const kinds = { token: 'token', secret: 'secret' };", 'if (token === "x") throw new Error("no token: give one");',
    "type Credentials = 'omit' | 'include';", "create table users (id text primary key, password text not null);", "update users set password = $1 where token = $2;", 'const token = "";', "const idempotencyKey = 'k-1';",
    "PWD=/home/app\nOLDPWD=/", "const text = tokens.map(token => 'x');", "- name: DB_PASSWORD\n  valueFrom: vault", "DB_PASSWORD=\n", "DB_PASSWORD=${DB_PASSWORD}", "DB_PASSWORD=${DB_PASSWORD:?has to be set}", 'PGPASSWORD="$DB_PASSWORD" psql', "PGPASSWORD=$password psql", "TOKEN=$(cat /run/token)", "password: <your password>", "password: {{ db_password }}", "password: # from the vault",
    "DB_PASSWORD=[redacted]", '{"password":"[redacted]","token":"***","cookie":""}', '{"body":{"token":"{token}"}}', "The password was reset, and the token had run out.", "tokens: 3\nkeyboard: x",
  ]) assert.equal(secretIn(text), null, text);
});

test("a configuration inside a command is taken apart, with the files that it has in it", () => {
  const bundle = (files: Record<string, string>) => ["node", "-e", "start()", "8080", JSON.stringify({ app: { port: 8081 }, files })];
  for (const [files, why] of [
    [{ "config.json": JSON.stringify({ apiKey: WORD }) }, /under the name apiKey, in files\.config\.json$/],
    [{ "config.json": JSON.stringify({ nested: JSON.stringify({ apiKey: WORD }) }) }, /under the name apiKey, in nested, in files\.config\.json$/],
    [{ "settings.ini": `password = ${WORD}` }, /under the name password, in files\.settings\.ini$/],
    [{ "server.mjs": `const token = "${WORD}";` }, /under the name token/],
    [{ ".env": "PORT=8081" }, /a file that programs keep secrets in, files\.\.env$/],
    [{ "home/.aws/credentials": "anything" }, /a file that programs keep secrets in, files\.home\/\.aws\/credentials$/],
  ] as const) {
    const said = secretInWords(bundle(files as Record<string, string>));
    assert.match(said ?? "accepted", why);
    assert.ok(!said!.includes(WORD));
    // Put together in one text as well.
    assert.notEqual(secretIn(bundle(files as Record<string, string>).join("\n")), null);
  }
  assert.equal(secretInWords(bundle({ "server.mjs": "const password = process.env.DB_PASSWORD;\nimport './db.mjs';", "schema.sql": "create table users (password text);" })), null);
  // Deeper than it is taken apart, it is still read.
  let deep = `{"apiKey":"${WORD}"}`;
  for (let level = 0; level < 9; level++) deep = JSON.stringify({ deep }).slice(0, 200_000);
  assert.notEqual(secretIn(deep.length < 200_000 ? deep : "password=x"), null);
});

test("the words of a command are looked at one by one, and as pairs", () => {
  for (const words of [["serve", "--password", WORD], ["serve", `--api-key=${WORD}`], ["env", `DB_PASSWORD=${WORD}`, "serve"], ["sh", "-c", `serve --token ${WORD}`]]) {
    assert.match(secretInWords(words) ?? "accepted", /^has a value under the name /, words.join(" "));
    assert.throws(() => assertNoSecret("the command", words), (error: Error) => !error.message.includes(WORD));
  }
  for (const words of [["serve", "--password-file", "/run/x"], ["serve", "--token", "--verbose"], ["serve", "--password"], ["serve", "--token", "$TOKEN"]]) assert.equal(secretInWords(words), null, words.join(" "));
});

test("a file is known by its name for one that keeps secrets, and an example of one is not", () => {
  for (const path of [".env", "app/.env.production", ".env.local", "prod.env", ".envrc", "home/.aws/credentials", ".aws/config", ".ssh/known", "id_ed25519", "keys/server.key", "store.p12", ".npmrc", ".pgpass", ".netrc", ".git-credentials", ".docker/config.json", ".kube/config", "credentials.json", "secrets.yaml", "service-account-1.json", ".virtax-state/api-key", "A/.ENV"]) assert.ok(isKeptForSecrets(path), path);
  for (const path of [".env.example", "app/.env.sample", "server.mjs", "environment.ts", "keys.mjs", "id_rsa.pub", "ca.pem", "config.json", "secrets.ts", "credentials.mjs", "docker/config.json", "app/monkey"]) assert.ok(!isKeptForSecrets(path), path);
  const allow = { key: undefined };
  assert.throws(() => assertMayBeCaptured({ own: null, parts: [{ what: "the shop: .env", path: ".env", text: "PORT=1" }] }, allow), /the shop: \.env is a file that programs keep secrets in\. Nothing was sent/);
});

test("a refusal repeats no value, also where a name is somebody else's data", () => {
  const odd = `${WORD}\u001b[2J <b>`;
  assert.deepEqual(namesOfSecrets({ [odd]: { password: "x" } }), ["….password"]);
  for (const part of [
    { what: "the settings", text: `DB_PASSWORD=${WORD}` }, { what: "the settings", text: `{"apiKey":"${WORD}"}` }, { what: "the settings", text: "x", data: { apiKey: WORD } }, { what: "the settings", text: "x", words: ["--password", WORD] },
  ]) assert.throws(() => assertMayBeCaptured({ own: null, parts: [part] }, { key: undefined }), (error) => error instanceof UsageError && /^the settings has a value under the name /.test(error.message) && !error.message.includes(WORD));
});

test("a long text costs no more than its length", () => {
  const long = 120_000;
  for (const piece of ["a", "a-", "a+", "a:", "\\", " ", 'password="', "token:", "<a>", "password=", '{"a":', "://a:", "?token=", "Bearer ", "\\\"token\\\":"]) {
    const started = performance.now();
    secretIn(piece.repeat(long / piece.length));
    assert.ok(performance.now() - started < 1500, JSON.stringify(piece));
  }
});

test("an image is taken by its digest and place, and for nobody's word", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  for (const known of [DEFAULT_IMAGE, GUEST_IMAGE, DEFAULT_IMAGE.replace("node@", "node:22-alpine@"), DEFAULT_IMAGE.replace("public.ecr.aws/docker", "docker.io")]) assert.equal(imageKindOf(known), "test", known);
  for (const other of [
    "public.ecr.aws/docker/library/node:22-alpine", "node:22", `registry.example/node@${digest}`, `${DEFAULT_IMAGE.split("@")[0]}@${digest}`,
    // The right digest at another place: nobody says that the cluster compares it.
    `registry.example/node@${DEFAULT_IMAGE.split("@")[1]}`, `registry.example:5000/a/b:tag@${GUEST_IMAGE.split("@")[1]}`,
  ]) {
    assert.throws(() => imageKindOf(other), (error) => error instanceof UsageError && /none of the images that are known here[^]*--own-image does not change that/.test(error.message), other);
  }
  for (const no of ["", " ", "https://registry.example/a", `user:${WORD}@registry.example/a`, `registry.example/a?key=${WORD}`, "a b", "../a", "a@sha256:abc", "a\nb", "-v", "a".repeat(600)]) {
    assert.throws(() => imageKindOf(no), (error) => error instanceof UsageError && /is no image reference/.test(error.message) && !error.message.includes(WORD), no);
  }
  const contents: Contents = { own: null, parts: [] };
  const allow = { key: "registry-key" };
  for (const word of [{}, { ownImage: true }, { ownData: true }, { ownImage: true, ownData: true }]) {
    assert.throws(() => preflight(contents, "registry.example/a", { ...allow, ...word }), /none of the images that are known here/);
    assert.throws(() => preflight({ ...contents, own: "the trace of x" }, DEFAULT_IMAGE, { ...allow, ...word }), /nobody has declared that the data of the trace of x/);
  }
  // Nor beside what is known: whoever says it means something else than what would be sent.
  assert.throws(() => preflight(contents, DEFAULT_IMAGE, { ...allow, ownImage: true }), /--own-image is not taken for a cluster any more/);
  assert.throws(() => preflight(contents, DEFAULT_IMAGE, { ...allow, ownData: true }), /--own-data is not taken for a cluster any more/);
  for (const image of ["registry.example/registry-key", `registry.example/${Buffer.from("registry-key").toString("hex")}`]) {
    assert.throws(() => preflight(contents, image, { ...allow, ownImage: true }), (error) => error instanceof UsageError && /the image reference holds what looks like the key of the cluster/.test(error.message) && !error.message.includes(image));
  }
  const known = preflight(contents, DEFAULT_IMAGE, allow);
  assert.deepEqual([known.image, known.data], ["test", "declared-synthetic"]);
});
