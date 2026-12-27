// Signatures, the store that several processes share, and who may do something for a while. The keys are made here and go with the test.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { Database, LEASES, LeaseLost, Leases } from "../../src/core/database.ts";
import { assertSigned, newKeys, readPrivateKey, readTrustedKey, signed } from "../../src/core/signing.ts";
import { UsageError } from "../../src/core/usage-error.ts";
import { ROOT, temporary } from "../support/index.ts";

const refused = (why: RegExp) => (error: Error) => error instanceof UsageError && why.test(error.message);

test("a statement is believed only as it was signed, for what it was signed, and from the key that is trusted", async (t) => {
  const directory = await temporary(t);
  const [mine, other] = [join(directory, "mine"), join(directory, "other")];
  const { keyId, publicPath } = newKeys(mine);
  newKeys(other);
  const [key, trusted] = [readPrivateKey(mine), readTrustedKey(publicPath)];
  const given = signed("test/1", { run: "one", n: 1 }, key);
  assert.equal(given.keyId, keyId);
  assert.deepEqual(assertSigned("test/1", JSON.parse(JSON.stringify(given)), trusted), { run: "one", n: 1 });
  // The order of its fields is no part of what it says.
  assert.deepEqual(assertSigned("test/1", { ...given, statement: { n: 1, run: "one" } }, trusted), { run: "one", n: 1 });
  const flipped = Buffer.from(given.signature, "base64");
  flipped[0]! ^= 1;
  for (const [what, forged, why] of [
    ["another statement", { ...given, statement: { run: "two", n: 1 } }, /does not hold/],
    ["one more field", { ...given, statement: { run: "one", n: 1, more: true } }, /does not hold/],
    ["another signature", { ...given, signature: flipped.toString("base64") }, /does not hold/],
    ["a cut signature", { ...given, signature: given.signature.slice(0, 40) }, /does not hold/],
    ["another way to write it", { ...given, signature: `${given.signature}\n` }, /does not hold/],
    ["no signature", { statement: given.statement, keyId }, /not signed/],
    ["nothing", null, /not signed/],
    ["somebody else's", signed("test/1", { run: "one", n: 1 }, readPrivateKey(other)), /another key/],
    ["somebody else's under this name", { ...signed("test/1", { run: "one", n: 1 }, readPrivateKey(other)), keyId }, /does not hold/],
  ] as const) assert.throws(() => assertSigned("test/1", forged, trusted), refused(why), what);
  assert.throws(() => assertSigned("test/2", given, trusted), refused(/does not hold/), "taken for a statement of another kind");
});

test("keys are never written over, and one that others can reach is not used", async (t) => {
  const directory = await temporary(t);
  const path = join(directory, "key");
  const { publicPath } = newKeys(path);
  assert.deepEqual([(await stat(path)).mode & 0o777, (await readFile(publicPath, "utf8")).includes("PRIVATE")], [0o600, false]);
  const before = await readFile(path, "utf8");
  assert.throws(() => newKeys(path), refused(/is there already/));
  assert.equal(await readFile(path, "utf8"), before);
  // A key that others can read may be anybody's, and to trust one that others can write is to trust them.
  await symlink(path, join(directory, "link"));
  assert.throws(() => readPrivateKey(join(directory, "link")), refused(/cannot be read: ELOOP/));
  for (const mode of [0o640, 0o604, 0o660]) {
    await chmod(path, mode);
    assert.throws(() => readPrivateKey(path), refused(/not for you alone/));
  }
  await chmod(path, 0o600);
  await chmod(publicPath, 0o666);
  assert.throws(() => readTrustedKey(publicPath), refused(/others can write/));
  await chmod(publicPath, 0o644);
  // Neither stands for the other, and a refusal repeats nothing of a key.
  const secret = before.split("\n")[1]!;
  assert.throws(() => readTrustedKey(path), (error: Error) => refused(/has no public key/)(error) && !error.message.includes(secret));
  assert.throws(() => readPrivateKey(publicPath), refused(/not for you alone|has no private key/));
  await writeFile(join(directory, "rubbish"), "-----BEGIN PRIVATE KEY-----\ncanary\n-----END PRIVATE KEY-----\n", { mode: 0o600 });
  assert.throws(() => readPrivateKey(join(directory, "rubbish")), (error: Error) => refused(/no key in it that can be read/)(error) && !error.message.includes("canary"));
});

const SCHEMA = { schema: `${LEASES}; CREATE TABLE counts (n INTEGER NOT NULL) STRICT; INSERT INTO counts VALUES (0)`, version: 1 };

test("the store is for its owner alone, and one that is damaged, open to others or of another version is refused", async (t) => {
  const directory = await temporary(t);
  const path = join(directory, "a", "store.db");
  new Database(path, SCHEMA).close();
  assert.deepEqual([(await stat(path)).mode & 0o777, (await stat(join(directory, "a"))).mode & 0o777], [0o600, 0o700]);
  assert.throws(() => new Database(path, { ...SCHEMA, version: 2 }), /made by another version/);
  await chmod(path, 0o644);
  assert.throws(() => new Database(path, SCHEMA), /not for you alone/);
  await chmod(path, 0o600);
  await symlink(path, join(directory, "link.db"));
  assert.throws(() => new Database(join(directory, "link.db"), SCHEMA), /ELOOP/);
  const bytes = await readFile(path);
  await mkdir(join(directory, "b"));
  await writeFile(join(directory, "b", "store.db"), bytes.fill(7, 4096, 9000), { mode: 0o600 });
  assert.throws(() => new Database(join(directory, "b", "store.db"), SCHEMA), /damaged|malformed|not a database/);
});

test("a change is whole or was not made, also one in another", async (t) => {
  const db = new Database(join(await temporary(t), "store.db"), SCHEMA);
  t.after(() => db.close());
  assert.throws(() => db.change(() => {
    db.run("UPDATE counts SET n = 5");
    db.change(() => db.run("UPDATE counts SET n = 6"));
    throw new Error("in the middle");
  }), /in the middle/);
  assert.equal(db.one("SELECT n FROM counts")!["n"], 0);
});

test("one holder at a time, and one that slept through its end changes nothing", async (t) => {
  let now = 1000;
  const db = new Database(join(await temporary(t), "store.db"), SCHEMA);
  t.after(() => db.close());
  const leases = new Leases(db, () => now);
  const first = leases.take("work", "one", 100)!;
  assert.deepEqual([first.fence, leases.take("work", "two", 100), leases.take("other", "two", 100)!.fence], [1, null, 1]);
  now += 99;
  leases.renew(first, 100);
  now += 99;
  assert.equal(leases.take("work", "two", 100), null);
  now += 1;
  // Nobody took it, and it is over all the same.
  assert.throws(() => leases.held(first), LeaseLost);
  const second = leases.take("work", "one", 100)!;
  assert.equal(second.fence, 2);
  // Of the same name, and still another one.
  assert.throws(() => leases.held(first), LeaseLost);
  assert.throws(() => leases.renew(first, 100), LeaseLost);
  leases.release(first);
  assert.equal(leases.take("work", "three", 100), null, "somebody gave back what was not theirs");
  leases.release(second);
  assert.equal(leases.take("work", "three", 100)!.fence, 3);
});

test("processes that come at once take one lease one after the other, and lose no change", { timeout: 60_000 }, async (t) => {
  const path = join(await temporary(t), "store.db");
  new Database(path, SCHEMA).close();
  const code = `
    import { Database, Leases } from ${JSON.stringify(join(ROOT, "src/core/database.ts"))};
    const db = new Database(${JSON.stringify(path)}, ${JSON.stringify(SCHEMA)});
    const leases = new Leases(db);
    const fences = [];
    while (fences.length < 5) {
      const lease = leases.take("work", String(process.pid), 60_000);
      if (lease === null) { await new Promise((later) => setTimeout(later, 1)); continue; }
      const { n } = db.one("SELECT n FROM counts");
      await new Promise((later) => setTimeout(later, 1));
      db.change(() => { leases.held(lease); db.run("UPDATE counts SET n = ?", n + 1); });
      fences.push(lease.fence);
      leases.release(lease);
    }
    console.log(JSON.stringify(fences));`;
  const all = await Promise.all(Array.from({ length: 6 }, () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", code])));
  const fences = all.flatMap(({ stdout }) => JSON.parse(stdout) as number[]).sort((one, other) => one - other);
  assert.deepEqual(fences, Array.from({ length: 30 }, (_, index) => index + 1));
  const db = new Database(path, SCHEMA);
  t.after(() => db.close());
  assert.equal(db.one("SELECT n FROM counts")!["n"], 30);
});
