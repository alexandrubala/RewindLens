import assert from "node:assert/strict";
import { test } from "node:test";
import { redact, withoutAddress } from "../../src/core/redact.ts";
import { UsageError } from "../../src/core/usage-error.ts";
import { mayBePlain, settingsFrom, warningOf } from "../../src/live/settings.ts";

test("both variables are needed, and only the missing ones are named", () => {
  const key = "canary-key";
  const message = (env: Record<string, string>) => {
    try {
      settingsFrom(env);
    } catch (error) {
      assert.ok(error instanceof UsageError);
      return error.message;
    }
    return "accepted";
  };
  assert.match(message({}), /VIRTAX_API and VIRTAX_API_KEY/);
  assert.match(message({ VIRTAX_API: "", VIRTAX_API_KEY: key }), /set VIRTAX_API in/);
  assert.match(message({ VIRTAX_API: "https://one.example", VIRTAX_API_KEY: " " }), /set VIRTAX_API_KEY in/);
  assert.ok(!message({ VIRTAX_API_KEY: key }).includes(key));
  assert.equal(message({ VIRTAX_API: "https://one.example", VIRTAX_API_KEY: key }), "accepted");
});

test("two clusters are told apart by a digest, without their address", () => {
  const digest = (api: string) => settingsFrom({ VIRTAX_API: api, VIRTAX_API_KEY: "k" }).apiSha256;
  assert.match(digest("https://one.example"), /^[0-9a-f]{64}$/);
  assert.equal(digest("https://one.example"), digest("https://one.example"));
  assert.notEqual(digest("https://one.example"), digest("https://two.example"));
});

test("a secret is taken out of every string, and nothing else changes", () => {
  const value = { why: "key k-123 refused, k-123", list: ["k-123", 7, null, true], deep: { a: { b: "fine" } } };
  assert.deepEqual(redact(value, "k-123"), { why: "key [redacted] refused, [redacted]", list: ["[redacted]", 7, null, true], deep: { a: { b: "fine" } } });
  assert.deepEqual(redact(value, undefined), value);
  assert.deepEqual(redact(value, ""), value);
});

test("spaces around a setting are nobody's meaning, and one inside is refused", () => {
  const { api, apiKey, apiSha256 } = settingsFrom({ VIRTAX_API: " https://one.example\n", VIRTAX_API_KEY: "\tcanary-key \r\n" });
  assert.deepEqual([api, apiKey], ["https://one.example", "canary-key"]);
  assert.equal(apiSha256, settingsFrom({ VIRTAX_API: "https://one.example", VIRTAX_API_KEY: "k" }).apiSha256);
  for (const odd of ["canary key", "canary\nkey", "canary\u0000key"]) {
    assert.throws(() => settingsFrom({ VIRTAX_API: "https://one.example", VIRTAX_API_KEY: odd }), (error) => error instanceof UsageError && /VIRTAX_API_KEY must have no space/.test(error.message) && !error.message.includes("canary"));
  }
});

test("a secret is found in the forms that it takes on its way, and in the names of fields", () => {
  const secret = "ca+na/ry=key:with%odd\"signs?&123";
  const base64 = (text: string) => Buffer.from(text).toString("base64");
  const forms = {
    "as the environment has it, with spaces": redact("key ca+na/ry=key:with%odd\"signs?&123 refused", ` ${secret}\n`),
    "in an address": redact(`https://example.com/?key=${encodeURIComponent(secret)}&next=1`, secret),
    "in an address, in small letters": redact(`?key=${encodeURIComponent(secret).replaceAll(/%[0-9A-F]{2}/g, (code) => code.toLowerCase())}&next=1`, secret),
    "in a form": redact(new URLSearchParams({ key: secret, next: "1" }).toString(), secret),
    "in JSON text": redact(JSON.stringify({ key: secret, next: 1 }), secret),
    "in base64": redact(`Basic ${base64(secret)}, next`, secret),
    "as hex": redact(`bytes ${Buffer.from(secret).toString("hex")} next`, secret),
  };
  const spelled = [secret, encodeURIComponent(secret), base64(secret), Buffer.from(secret).toString("hex")];
  for (const [form, text] of Object.entries(forms)) {
    assert.match(text, /\[redacted\]/, form);
    for (const each of spelled) assert.ok(!text.toLowerCase().includes(each.toLowerCase()), `${form}: ${text}`);
  }
  assert.match(forms["in an address"], /^https:\/\/example\.com\/\?key=\[redacted\]&next=1$/);
  // With a name before it, as in a header, at each of the places where it can begin.
  for (const user of ["", "u:", "us:", "user:", "users:"]) {
    for (const encoded of [base64(user + secret), Buffer.from(user + secret).toString("base64url")]) {
      const left = redact(encoded, secret).split("[redacted]");
      assert.equal(left.length, 2, user);
      const told = Buffer.from(left.join(""), "base64").toString("latin1");
      assert.ok(!told.includes(secret.slice(3, -3)) && left.join("").length <= user.length * 2 + 10, `${user}: ${left}`);
    }
  }
  assert.deepEqual(redact({ [secret]: 1, [`${secret}2`]: { [secret]: [secret] }, "[redacted]": 3 }, secret), { "[redacted] 2": 1, "[redacted]2": { "[redacted]": ["[redacted]"] }, "[redacted]": 3 });
});

test("a short secret is taken out as it is, and does not eat into other words", () => {
  assert.equal(redact("abc YWJj 616263 and more", "abc"), "[redacted] YWJj 616263 and more");
  const text = "nothing of it is in here, and nothing is changed: a+b/c==";
  assert.equal(redact(text, "canary-key-that-must-not-show"), text);
});

test("plain text goes to no address that could be the open internet's, whatever form it is written in", () => {
  const rows: [address: string, loopback: boolean, inPrivate: boolean][] = [
    ["127.0.0.1", true, true], ["127.9.9.9", true, true], ["::1", true, true], ["::ffff:127.0.0.1", true, true],
    ["10.255.0.1", false, true], ["172.16.0.1", false, true], ["172.31.255.255", false, true], ["192.168.7.7", false, true], ["100.64.0.9", false, true], ["::ffff:10.0.0.1", false, true], ["fd00::7", false, true], ["fe80::dead:beef%en9", false, true],
    ["172.32.0.1", false, false], ["100.128.0.1", false, false], ["192.169.0.1", false, false], ["203.0.113.10", false, false], ["8.8.8.8", false, false], ["::ffff:8.8.8.8", false, false], ["2001:db8::1", false, false], ["0.0.0.0", false, false],
    ["", false, false], ["10.0.0.1.example.com", false, false], ["0x7f.1", false, false],
  ];
  for (const [address, loopback, inPrivate] of rows) assert.deepEqual([mayBePlain("loopback", address), mayBePlain("private", address)], [loopback, inPrivate], address);
});

test("an address is encrypted unless an exception is named, and the settings say which it is", () => {
  const of = (env: Record<string, string>) => settingsFrom({ VIRTAX_API_KEY: "k", ...env }).transport;
  assert.equal(of({ VIRTAX_API: "https://one.example" }), "tls");
  assert.equal(of({ VIRTAX_API: "192.168.7.7", VIRTAX_PLAINTEXT: "private" }), "private");
  // A name can stand for anything, so it is looked at when it is resolved.
  assert.equal(of({ VIRTAX_API: "cluster.example", VIRTAX_PLAINTEXT: "loopback" }), "loopback");
  for (const api of ["one.example", "192.168.7.7", "127.0.0.1"]) assert.throws(() => of({ VIRTAX_API: api }), UsageError);
  assert.deepEqual([warningOf("tls"), /private network may read it/.test(warningOf("private")!)], [null, true]);
});

test("the cluster's address is taken out as a whole name, and one of this computer is left", () => {
  const said = { why: "Name resolution failed for target dns:API.one.example:443", list: ["https://api.one.example/x", "api.one.example.", "my-api.one.example", "api.one.example.org"], n: 1 };
  assert.deepEqual(withoutAddress(said, " https://api.one.example:443/ "), { why: "Name resolution failed for target dns:API.one.example:443".replace("API.one.example", "[cluster]"), list: ["https://[cluster]/x", "[cluster].", "my-api.one.example", "api.one.example.org"], n: 1 });
  assert.equal(withoutAddress("10.0.0.1:7400, 10.0.0.12 and 110.0.0.1", "10.0.0.1"), "[cluster]:7400, 10.0.0.12 and 110.0.0.1");
  assert.equal(withoutAddress("[fd00::7]:7400 and fd00::71", "[fd00::7]:7400"), "[[cluster]]:7400 and fd00::71");
  for (const here of [undefined, "", "127.0.0.1", "localhost", "[::1]:7400"]) assert.deepEqual(withoutAddress({ at: "127.0.0.1 localhost ::1" }, here), { at: "127.0.0.1 localhost ::1" });
});
