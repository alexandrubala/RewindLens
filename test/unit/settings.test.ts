import assert from "node:assert/strict";
import { test } from "node:test";
import { redact } from "../../src/core/redact.ts";
import { UsageError } from "../../src/core/usage-error.ts";
import { settingsFrom } from "../../src/live/settings.ts";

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
  assert.match(message({ VIRTAX_API: "203.0.113.10", VIRTAX_API_KEY: " " }), /set VIRTAX_API_KEY in/);
  assert.ok(!message({ VIRTAX_API_KEY: key }).includes(key));
  assert.equal(message({ VIRTAX_API: "203.0.113.10", VIRTAX_API_KEY: key }), "accepted");
});

test("two clusters are told apart by a digest, without their address", () => {
  const digest = (api: string) => settingsFrom({ VIRTAX_API: api, VIRTAX_API_KEY: "k" }).apiSha256;
  assert.match(digest("203.0.113.10"), /^[0-9a-f]{64}$/);
  assert.equal(digest("203.0.113.10"), digest("203.0.113.10"));
  assert.notEqual(digest("203.0.113.10"), digest("203.0.113.11"));
});

test("a secret is taken out of every string, and nothing else changes", () => {
  const value = { why: "key k-123 refused, k-123", list: ["k-123", 7, null, true], deep: { a: { b: "fine" } } };
  assert.deepEqual(redact(value, "k-123"), { why: "key [redacted] refused, [redacted]", list: ["[redacted]", 7, null, true], deep: { a: { b: "fine" } } });
  assert.deepEqual(redact(value, undefined), value);
  assert.deepEqual(redact(value, ""), value);
});
