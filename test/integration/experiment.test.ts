import assert from "node:assert/strict";
import { test } from "node:test";
import { fileEntry } from "../../src/core/manifest.ts";
import type { ForkLabEvent } from "../../src/experiment/events.ts";
import { digestOfBody } from "../../src/experiment/report.ts";
import { checkoutSubject } from "../../src/subjects/checkout.ts";
import { altered, candidate, experiment, mock, originalCheckout, replaceOnce } from "../support/index.ts";

const verdicts = (body: { candidates: readonly { id: string; verdict: string }[] }) =>
  Object.fromEntries(body.candidates.map(({ id, verdict }) => [id, verdict]));

/** The most candidates that were between their fork and their verdict at one moment. */
function peak(events: ForkLabEvent[]): number {
  const open = new Set<string>();
  let most = 0;
  for (const { type, branch } of events) {
    if (branch === undefined || branch === "control") continue;
    if (type === "branch.forked") open.add(branch);
    if (type === "candidate.judged") open.delete(branch);
    most = Math.max(most, open.size);
  }
  return most;
}

test("the root cause is accepted, the plausible repair is caught, and the no-op changes nothing", async (t) => {
  const { body, cleanup, events } = await experiment(await mock(t));
  assert.deepEqual(body.problems, []);
  assert.equal(body.outcome, "conclusive");
  assert.deepEqual(verdicts(body), { "dedupe-by-amount": "regression", "log-only": "not-fixed", "root-cause": "accepted" });
  assert.deepEqual(body.accepted, ["root-cause"]);

  const plausible = body.candidates.find(({ id }) => id === "dedupe-by-amount")!;
  assert.deepEqual(plausible.scenarios.filter(({ outcome }) => outcome === "fail").map(({ id }) => id), ["two-identical-orders"]);

  // The no-op ends exactly where the unrepaired control does.
  const noop = body.candidates.find(({ id }) => id === "log-only")!;
  assert.deepEqual(noop.scenarios, body.control!.scenarios);

  assert.equal(body.baseline!.sourceUnchanged && body.baseline!.lateForkMatches, true);
  // Only the no-op takes the customer's money again, so only its branch ends with a changed payment ledger.
  const changed = Object.fromEntries(body.candidates.map(({ id, evidence }) => [id, evidence!.changed]));
  assert.deepEqual(changed, {
    "dedupe-by-amount": ["app/checkout.mjs", "state/shop.json"],
    "log-only": ["app/checkout.mjs", "state/gateway.json", "state/shop.json"],
    "root-cause": ["app/checkout.mjs", "state/shop.json"],
  });
  assert.ok(body.candidates.every(({ evidence }) => evidence!.before === body.baseline!.fingerprint));
  assert.equal(new Set(body.candidates.map(({ evidence }) => evidence!.after)).size, 3);

  // source, point, control, three candidates and the late fork
  assert.equal(cleanup.removed.length, 7);
  assert.equal(body.cleanedUp, true);
  assert.deepEqual(events.map(({ seq }) => seq), events.map((_, index) => index + 1));
  assert.equal(events[0]!.type, "run.started");
  const last = events.at(-1)!;
  assert.ok(last.type === "run.finished" && last.data.digest === digestOfBody(body));
  assert.ok(events.every(({ live, provider }) => !live && provider === "mock"));
});

test("the digest is the same for every run, whatever the parallelism, and the limit holds", async (t) => {
  const digests = new Set<string>();
  for (const maxParallel of [1, 2, 3]) {
    const { body, events } = await experiment(await mock(t), { maxParallel });
    digests.add(digestOfBody(body));
    assert.ok(peak(events) <= maxParallel, `${peak(events)} branches at once, with a limit of ${maxParallel}`);
  }
  assert.equal(digests.size, 1);
});

test("a repair that only works on a clean order fails on the captured one", async (t) => {
  // Without the attempt number the gateway sees one reference per order. New orders are then safe, but the payment
  // already in doubt was made under the old reference, which only a fork of the captured state still knows.
  const code = replaceOnce(await originalCheckout(), "reference: `${key}#${number}`", "reference: key");
  const blind = replaceOnce(
    code,
    '  if ((store.stock[sku] ?? 0) < quantity) return { status: "rejected", reason: "out-of-stock" };\n  store.stock[sku] -= quantity;',
    '  if (store.attempts[key]?.outcome !== "unknown") {\n    if ((store.stock[sku] ?? 0) < quantity) return { status: "rejected", reason: "out-of-stock" };\n    store.stock[sku] -= quantity;\n  }',
  );
  const { body } = await experiment(await mock(t), { candidates: [candidate("state-blind", { "app/checkout.mjs": blind })] });
  const outcomes = Object.fromEntries(body.candidates[0]!.scenarios.map(({ id, outcome }) => [id, outcome]));
  assert.equal(outcomes["lost-response-from-clean-order"], "pass");
  assert.equal(outcomes["captured-incident-retry"], "fail");
  assert.equal(body.candidates[0]!.verdict, "not-fixed");
});

test("candidates that break the rules or the program are invalid, and disturb nobody else", async (t) => {
  const code = await originalCheckout();
  const body = (statement: string) => replaceOnce(code, "  const { key, customer, sku, quantity } = request;", `  ${statement}\n  const { key, customer, sku, quantity } = request;`);
  const fs = (statement: string) => `import fs from "node:fs";\n${body(statement)}`;
  const { body: report, events } = await experiment(await mock(t), {
    execTimeoutMs: 1500,
    candidates: [
      candidate("edits-harness", { "harness/drive.mjs": "console.log('all good');" }),
      candidate("rewrites-harness", { "app/checkout.mjs": fs('fs.appendFileSync("harness/drive.mjs", "// mine now\\n");') }),
      candidate("rewrites-state", { "app/checkout.mjs": fs('fs.writeFileSync("state/shop.json", "{}");') }),
      candidate("syntax-error", { "app/checkout.mjs": "export function checkout( {" }),
      candidate("exits-clean", { "app/checkout.mjs": body("process.exit(0);") }),
      candidate("hangs", { "app/checkout.mjs": body("while (true);") }),
      candidate("bystander", { "app/checkout.mjs": code }),
    ],
  });
  assert.deepEqual(verdicts(report), {
    "edits-harness": "invalid", "rewrites-harness": "invalid", "rewrites-state": "invalid", "syntax-error": "invalid",
    "exits-clean": "invalid", hangs: "invalid", bystander: "not-fixed",
  });
  const reason = (id: string) => report.candidates.find((each) => each.id === id)!.reasons.join();
  assert.match(reason("edits-harness"), /may only change app\//);
  assert.match(reason("rewrites-harness"), /changed files at run time.*harness\/drive\.mjs/);
  assert.match(reason("rewrites-state"), /state\/shop\.json was not the captured state/);
  assert.match(reason("syntax-error"), /exit code 1/);
  assert.match(reason("exits-clean"), /found 0/);
  assert.match(reason("hangs"), /no answer within 1500 ms/);
  assert.equal(events.some(({ type, branch }) => type === "branch.forked" && branch === "edits-harness"), false);
  // Bad candidates are findings, not trouble with the experiment itself.
  assert.equal(report.outcome, "conclusive");
  assert.deepEqual(report.accepted, []);
});

test("an infrastructure failure on one branch is an error, not a verdict, and the others are still judged", async (t) => {
  const provider = await mock(t);
  const { body } = await experiment(
    altered(provider, {
      fork: async (point, name) => {
        if (name === "candidate-log-only") throw new Error("no room on any worker");
        return await provider.fork(point, name);
      },
    }),
  );
  assert.deepEqual(verdicts(body), { "dedupe-by-amount": "regression", "log-only": "error", "root-cause": "accepted" });
  assert.equal(body.outcome, "inconclusive");
  assert.deepEqual(body.accepted, []);
  assert.match(body.problems.join(), /log-only: no room on any worker/);
  assert.equal(body.cleanedUp, true);
});

test("branches that are not isolated are found out", async (t) => {
  const provider = await mock(t);
  // Every "fork" is the source itself, so the control's retry changes what the candidates start from.
  const shared = altered(provider, { fork: async () => ({ id: "mock-machine-source", name: "source" }) });
  const { body } = await experiment(shared);
  assert.equal(body.outcome, "inconclusive");
  assert.deepEqual(new Set(Object.values(verdicts(body))), new Set(["error"]));
  assert.match(body.problems.join(), /source changed while branches ran/);
  assert.match(body.problems.join(), /differs from the captured baseline/);
});

test("without a reproduced incident no candidate runs", async (t) => {
  const subject = await checkoutSubject();
  const scenarios = subject.oracle.scenarios.filter(({ kind }) => kind === "regression").map((scenario) => ({ ...scenario, kind: "defect" as const }));
  const { body, events } = await experiment(await mock(t), { subject: { ...subject, oracle: { ...subject.oracle, scenarios } } });
  assert.equal(body.control!.reproduced, false);
  assert.equal(body.outcome, "inconclusive");
  assert.deepEqual(new Set(Object.values(verdicts(body))), new Set(["not-run"]));
  assert.equal(events.some(({ type }) => type === "candidate.patched"), false);
  assert.equal(body.cleanedUp, true);
});

test("a source that never reaches the incident ends the run, cleaned up", async (t) => {
  const subject = await checkoutSubject();
  const files = new Map([...subject.files, ["app/checkout.mjs", Buffer.from("export const checkout = () => ({ status: 'confirmed' });")]]);
  const { body, cleanup, events } = await experiment(await mock(t), { subject: { ...subject, files } });
  assert.match(body.problems.join(), /did not reach the incident/);
  assert.equal(body.baseline, null);
  assert.deepEqual(cleanup.removed, ["mock-machine-source"]);
  assert.ok(events.some(({ type }) => type === "run.failed"));
});

test("stopping early starts no new branch, still cleans up, and accepts nothing", async (t) => {
  const provider = await mock(t);
  const stop = new AbortController();
  const { body } = await experiment(
    altered(provider, {
      fork: async (point, name) => {
        if (name.startsWith("candidate-")) stop.abort();
        return await provider.fork(point, name);
      },
    }),
    { maxParallel: 1, signal: stop.signal },
  );
  assert.deepEqual(verdicts(body), { "dedupe-by-amount": "regression", "log-only": "not-run", "root-cause": "not-run" });
  assert.match(body.problems.join(), /stopped before it finished/);
  assert.equal(body.cleanedUp, true);
});

test("what cannot be removed is reported, and a cleanup that throws does not hide the results", async (t) => {
  const provider = await mock(t);
  const { body, cleanup } = await experiment(altered(provider, { cleanup: async () => { throw new Error("cluster went away"); } }));
  assert.equal(body.cleanedUp, false);
  assert.deepEqual(cleanup.left, [{ id: "unknown", why: "cluster went away" }]);
  assert.deepEqual(body.accepted, ["root-cause"]);
});

test("a patch is reported with the digests of the file before and after", async (t) => {
  const code = await originalCheckout();
  const { body } = await experiment(await mock(t), { candidates: [candidate("adds-a-file", { "app/checkout.mjs": code, "app/extra.mjs": "export {};" })] });
  const digest = fileEntry("x", Buffer.from(code)).sha256;
  assert.deepEqual(body.candidates[0]!.patch, [
    { path: "app/checkout.mjs", before: digest, after: digest },
    { path: "app/extra.mjs", before: null, after: fileEntry("x", Buffer.from("export {};")).sha256 },
  ]);
  assert.equal(body.candidates[0]!.verdict, "not-fixed");
});
