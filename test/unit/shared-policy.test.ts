// What may be in a snapshot. Every person, number and key here is made up, or is one that is published as an example.
import assert from "node:assert/strict";
import { test } from "node:test";
import { personalIn } from "../../src/core/personal.ts";
import { UsageError } from "../../src/core/usage-error.ts";
import { incidentIds } from "../../src/incidents/index.ts";
import { assertMayBeCaptured, MOST_SCANNED, type Contents, type Part } from "../../src/live/capture-policy.ts";
import { DEFAULT_IMAGE, GUEST_IMAGE } from "../../src/live/images.ts";
import { approvedFixture, assertMayBeShared } from "../../src/service/shared-policy.ts";

const allow = { ownAllowed: false, key: undefined };
const madeUp = (...parts: Part[]): Contents => ({ own: null, parts });
const refusedWith = (why: RegExp, canary = "canary") => (error: Error) => error instanceof UsageError && why.test(error.message) && !error.message.includes(canary);

/** With the check digit that belongs to them. */
const CNP = ((twelve: string) => twelve + ([...twelve].reduce((sum, digit, index) => sum + Number(digit) * Number("279146358279"[index]), 0) % 11 % 10))("190010140001");
const PERSONAL: readonly (readonly [kind: RegExp, text: string])[] = [
  [/e-mail address/, ["maria.canary", "canary-mail.ro"].join("@")],
  [/phone number/, "+40 721 234 567"],
  [/bank account/, "GB82 WEST 1234 5698 7654 32"],
  [/payment card/, "4539 1488 0343 6467"],
  [/personal number/, CNP],
  [/social security number/, "123-45-6789"],
];

test("what looks like a real person's is found in other text, and named by its kind alone", () => {
  for (const [kind, text] of PERSONAL) for (const around of [text, `the order of ${text}, paid`, JSON.stringify({ note: text })]) assert.match(personalIn(around) ?? "nothing", kind, around);
});

test("what is kept free for examples, and what only looks like it, is nobody's", () => {
  for (const text of [
    "ana@example.com", "ana@shop.example", "root@db.test", "+1 202 555 0123", "4242 4242 4242 4242", "GB00 WEST 1234 5698 7654 32", "1766836800000", "2026-12-27T10:11:12.123Z", "forklab@sha256:0123",
    "4539 1488 0343 6468", "0.4539148803436467", "a".repeat(5000), "1-2-3", `${"1".repeat(12)}2`, "f16352aa77253f9f6410219f78924dc1aa107c44253e2fad099a578447e50ea5", "v@1.2.3", "SELECT a@b",
  ]) assert.equal(personalIn(text), null, text.slice(0, 80));
  const started = performance.now();
  for (const text of ["a.".repeat(200_000), "+1 ".repeat(200_000), "4539 ".repeat(200_000), "GB82 ".repeat(200_000), "a@".repeat(200_000)]) personalIn(text);
  assert.ok(performance.now() - started < 5000, "a long text costs more than its length");
});

test("data that is declared to be made up and does not look like it takes the word for real data", () => {
  for (const [kind, text] of PERSONAL) {
    const contents = madeUp({ what: "the trace", text: JSON.stringify({ note: text }) });
    assert.throws(() => assertMayBeCaptured(contents, allow), (error: Error) => refusedWith(kind, text)(error) && /declared to be made up/.test(error.message) && /--own-data/.test(error.message));
    // With that word it goes, and is called what it is.
    assert.equal(assertMayBeCaptured(contents, { ...allow, ownAllowed: true }).data, "own");
  }
  assert.equal(assertMayBeCaptured(madeUp({ what: "the trace", text: "ana@example.com" }), allow).data, "declared-synthetic");
});

test("a look that fails, or that would be too long, lets nothing through and quotes nothing", () => {
  const broken = { what: "the trace", text: "fine", data: { get note(): unknown { throw new Error("canary in an error"); } } };
  assert.throws(() => assertMayBeCaptured(madeUp(broken), { ...allow, ownAllowed: true }), refusedWith(/^the trace could not be looked through\. Nothing was sent/));
  const half = "x".repeat(MOST_SCANNED / 2 + 1);
  assert.throws(() => assertMayBeCaptured(madeUp({ what: "one", text: half }, { what: "other", text: half }), { ...allow, ownAllowed: true }), refusedWith(/at most \d+ are looked through\. Nothing was sent/));
});

test("a snapshot is said to hold the arguments that the cluster keeps too, and what nobody has shown of its storage", () => {
  const { holds, unseen } = assertMayBeCaptured(madeUp({ what: "the trace", text: "x" }), allow);
  assert.match(holds.join("\n"), /all memory[^]*every disk[^]*arguments and the environment of every process[^]*cluster's own records/);
  assert.match(unseen.join("\n"), /storage is encrypted, and whether what is removed from it can still be read/);
});

test("where tenants share a cluster only the incidents that were read here are run, on an image that is known", () => {
  for (const id of incidentIds) {
    const { contents, sha256 } = approvedFixture(id);
    assert.match(sha256, /^[0-9a-f]{64}$/);
    for (const image of [DEFAULT_IMAGE, GUEST_IMAGE]) assert.equal(assertMayBeShared(contents, image).data, "declared-synthetic");
  }
  for (const id of ["../checkout", "canary", "", "__proto__", "constructor"]) assert.throws(() => approvedFixture(id), refusedWith(/only the incidents of this repository/));
});

test("no word is taken there for an image, for data, or for a part that nobody has read", () => {
  const { contents } = approvedFixture("checkout");
  const image = (given: string) => () => assertMayBeShared(contents, given);
  for (const other of ["registry.example/canary@sha256:" + "0".repeat(64), "node:22-alpine", DEFAULT_IMAGE.replace("public.ecr.aws", "canary.example"), DEFAULT_IMAGE.slice(0, -1) + "1", "canary image", ""]) assert.throws(image(other), refusedWith(/none of those that are known here/));
  assert.throws(() => assertMayBeShared({ ...contents, own: "the trace" }, DEFAULT_IMAGE), refusedWith(/no word is taken for it/));
  // Declared to be made up, with nothing in it that any scan could find. It still is not what was read.
  const [first, ...rest] = contents.parts;
  for (const part of [{ ...first!, text: `${first!.text} ` }, { what: "the canary", text: "a story about somebody" }]) {
    const changed = part.what === "the canary" ? [...contents.parts, part] : [part, ...rest];
    assert.throws(() => assertMayBeShared({ own: null, parts: changed }, DEFAULT_IMAGE), (error: Error) => /is not, to the byte, a part of an incident that was read here/.test(error.message));
  }
});
