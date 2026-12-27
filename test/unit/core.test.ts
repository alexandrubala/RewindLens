import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson, digestOf } from "../../src/core/canonical.ts";
import { changedPaths, fileEntry, manifestOf, withFiles } from "../../src/core/manifest.ts";
import { assertRelativePath } from "../../src/core/paths.ts";
import { mapLimit } from "../../src/core/pool.ts";

test("canonical JSON ignores key order, keeps list order and drops undefined", () => {
  assert.equal(canonicalJson({ b: [2, 1], a: { d: null, c: undefined } }), '{"a":{"d":null},"b":[2,1]}');
  assert.equal(digestOf({ a: 1, b: 2 }), digestOf({ b: 2, a: 1 }));
  assert.notEqual(digestOf([1, 2]), digestOf([2, 1]));
  assert.throws(() => canonicalJson({ a: Number.NaN }), TypeError);
});

test("paths that could leave the workspace are refused", () => {
  for (const path of ["", "/etc/passwd", "../x", "a/../../x", "a//b", "./a", "a/", "a\\b", "a\0b"]) {
    assert.throws(() => assertRelativePath(path), /unsafe path/, path);
  }
  assert.equal(assertRelativePath("app/checkout.mjs"), "app/checkout.mjs");
});

test("a fingerprint depends on content and not on the order files were read in", () => {
  const a = fileEntry("a", Buffer.from("1"));
  const b = fileEntry("b", Buffer.from("2"));
  assert.equal(manifestOf([a, b]).fingerprint, manifestOf([b, a]).fingerprint);
  assert.notEqual(manifestOf([a, b]).fingerprint, manifestOf([a, fileEntry("b", Buffer.from("3"))]).fingerprint);
});

test("changed paths cover added, removed and edited files, except the ignored ones", () => {
  const before = manifestOf(["app/a", "app/b", "state/s"].map((path) => fileEntry(path, Buffer.from("old"))));
  const after = manifestOf([fileEntry("app/a", Buffer.from("new")), fileEntry("app/c", Buffer.from("old")), fileEntry("state/s", Buffer.from("new"))]);
  assert.deepEqual(changedPaths(before, after, ["state/"]), ["app/a", "app/b", "app/c"]);
  assert.deepEqual(changedPaths(before, withFiles(before, new Map([["app/a", Buffer.from("new")]]))), ["app/a"]);
});

test("the pool reaches its limit, never passes it, and answers in order", async () => {
  let running = 0;
  let peak = 0;
  let release = () => {};
  const bothRunning = new Promise<void>((resolve) => (release = resolve));
  const results = await mapLimit([1, 2, 3, 4, 5], 2, async (item) => {
    peak = Math.max(peak, ++running);
    if (running === 2) release();
    // Holds the first item until a second one runs beside it, so reaching the limit does not depend on timing.
    await bothRunning;
    running--;
    return item * 10;
  });
  assert.equal(peak, 2);
  assert.deepEqual(results, [10, 20, 30, 40, 50]);
});

test("the pool waits for all that it has started before it says that something failed, and starts nothing more", async () => {
  const events: string[] = [];
  let finish = () => {};
  const slow = new Promise<void>((resolve) => (finish = resolve));
  const work = mapLimit(["slow", "fails", "never"], 2, async (item) => {
    events.push(`${item} began`);
    if (item === "fails") throw new Error("the first failure");
    await slow;
    events.push(`${item} ended`);
    throw new Error("a later failure");
  });
  const settled = work.catch((error: Error) => events.push(error.message));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["slow began", "fails began"]);
  finish();
  await settled;
  assert.deepEqual(events, ["slow began", "fails began", "slow ended", "the first failure"]);
});

test("the pool starts nothing new after an abort, and refuses a limit below 1", async () => {
  const stop = new AbortController();
  const started: number[] = [];
  const results = await mapLimit([1, 2, 3], 1, async (item) => { started.push(item); stop.abort(); return item; }, stop.signal);
  assert.deepEqual(started, [1]);
  assert.deepEqual(results, [1, undefined, undefined]);
  await assert.rejects(mapLimit([1], 0, async (item) => item), RangeError);
});
