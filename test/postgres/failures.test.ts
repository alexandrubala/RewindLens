// Applications and configurations that go wrong on a real PostgreSQL. Each has to end in an error that says what it was, or
// in a crash that is reported as one. None may end in an observation that somebody could judge.
import assert from "node:assert/strict";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { httpPostgres } from "../../src/adapters/http-postgres/adapter.ts";
import { diagnose } from "../../src/causal/diagnosis.ts";
import { replay, type Job } from "../../src/causal/lab.ts";
import { happens } from "../../src/incidents/incident.ts";
import { containersFor, withoutPostgres } from "../support/containers.ts";
import { ROOT, temporary } from "../support/index.ts";
import { vouchersIncident, vouchersTrace } from "../support/vouchers/vouchers.ts";

const VOUCHERS = join(ROOT, "test/support/vouchers");
const job = (events: Job["events"]): Omit<Job, "nonce"> => ({ seed: 1, events, patch: null, onInapplicable: "stop" });
const redeems = (voucher: string) => ["voucher.redeemed", { voucher, campaign: "spring", amount: 1 }] as const;

/** The voucher service with one thing changed in it. */
async function altered(t: TestContext, file: string, from: string, to: string) {
  const directory = join(await temporary(t), "app");
  await cp(VOUCHERS, directory, { recursive: true });
  const text = await readFile(join(directory, file), "utf8");
  assert.equal(text.split(from).length, 2, `${from} is not once in ${file}`);
  await writeFile(join(directory, file), text.replace(from, () => to));
  const { adapter, app } = httpPostgres(directory);
  return { lab: containersFor(t, adapter), adapter, app };
}

describe("what goes wrong is never a finding", { concurrency: 4, skip: withoutPostgres }, () => {
  for (const [what, file, from, to, why] of [
    ["SQL in the setup that fails", "campaigns.sql", "('autumn', 100)", "('spring', 1)", /has no application to ask: campaigns\.sql failed: .*duplicate key value violates unique constraint/s],
    ["a setup that wants to be the server", "campaigns.sql", "INSERT", "CREATE ROLE boss SUPERUSER; INSERT", /campaigns\.sql failed: .*permission denied to create role/s],
    ["an application that ends at its start", "service.cjs", "(async () => {", "process.stderr.write('no licence'); process.exit(7);(async () => {", /has no application to ask: the application ended with code 7: no licence/],
    ["one that opens other sessions than it said", "service.cjs", '["till-a", "till-b", "till-c"]', '["till-a", "till-b"]', /was not ready in time: its database sessions are till-a, till-b, and not till-a, till-b, till-c/],
    ["one that is never healthy", "service.cjs", '[200, "up"]', '[503, "soon"]', /was not ready in time: \/up answers 503/],
    ["an invariant that asks for no such column", "adapter.json", "SELECT c.id AS subject", "SELECT c.name AS subject", /column c\.name does not exist/],
    ["an invariant that would write", "adapter.json", '"within-budget": "SELECT', '"counts": "SELECT \'x\' AS subject, txid_current()::int AS found, setval(\'s\', 1)", "within-budget": "SELECT', /relation \\?"s\\?" does not exist|read-only transaction/],
    ["a query to observe that ends in another statement", "adapter.json", "SELECT voucher, campaign, amount FROM redemptions", "SELECT 1) r), 1); DROP TABLE redemptions; SELECT ((SELECT 1", /syntax error|permission denied|must be owner|read-only transaction/],
  ] satisfies [string, string, string, string, RegExp][]) {
    test(what, async (t) => {
      const limits = file === "service.cjs" ? { file: "adapter.json", from: '"settleMs": 8000', to: '"settleMs": 8000, "bootMs": 10000' } : null;
      const { lab, app } = await altered(t, file, from, to).then(async (made) => {
        if (limits === null) return made;
        // Shorter, so that waiting for what never comes takes no minute.
        const directory = join(await temporary(t), "app");
        await cp(VOUCHERS, directory, { recursive: true });
        await writeFile(join(directory, file), (await readFile(join(directory, file), "utf8")).replace(from, () => to));
        await writeFile(join(directory, limits.file), (await readFile(join(directory, limits.file), "utf8")).replace(limits.from, limits.to));
        const short = httpPostgres(directory);
        return { lab: containersFor(t, short.adapter), adapter: short.adapter, app: short.app };
      });
      const branch = await lab.start("one", app);
      await assert.rejects(replay(lab, branch, job([]), 60_000), why);
    });
  }

  test("an invariant that gives no number", async (t) => {
    const { lab, app } = await altered(t, "adapter.json", "FROM campaigns c JOIN redemptions r ON r.campaign = c.id GROUP BY c.id HAVING sum(r.amount) > c.budget", "FROM campaigns c LEFT JOIN redemptions r ON r.campaign = c.id GROUP BY c.id");
    await assert.rejects(replay(lab, await lab.start("one", app), job([]), 60_000), /ended with code 1: "the invariant within-budget has to give a text \\"subject\\" and a whole number \\"found\\", and gave \{\\"subject\\":\\"autumn\\",\\"found\\":null\}"$/);
  });

  test("a request that never ends, waits at no gate and for no lock: an error, and no job after it", async (t) => {
    const { lab, app } = await altered(t, "service.cjs", "await hold(`budget-read:${wanted.voucher}`, operation, campaign);", "await new Promise(() => {});");
    const branch = await lab.start("one", app);
    await assert.rejects(replay(lab, branch, job(happens([redeems("V-1")])), 60_000), /s1: the application did not come to rest within 8000 ms: voucher V-1 got no answer/);
    await assert.rejects(replay(lab, branch, job([]), 60_000), /an earlier job failed here/);
  });

  test("an application that dies of an event: a crash, with its last words, after the steps that led there", async (t) => {
    const { lab, app } = await altered(t, "rules.cjs", "  await session.query(", "  if (voucher === \"V-2\") { console.error(\"cannot go on\"); process.exit(9); }\n  await session.query(");
    const branch = await lab.start("one", app);
    const goesOn = (voucher: string) => ["voucher.goes-on", { voucher }] as const;
    const { crash, steps } = await replay(lab, branch, job(happens([redeems("V-1"), goesOn("V-1"), redeems("V-2"), goesOn("V-2"), redeems("V-3")])), 60_000);
    assert.match(crash!, /^the application ended with code 9: cannot go on$/);
    assert.deepEqual(steps.map(({ id }) => id), ["s1", "s2", "s3", "s4"]);
  });

  test("a whole diagnosis of an application that cannot start: inconclusive, with the reason, and all of it removed", async (t) => {
    const { lab, adapter, app } = await altered(t, "campaigns.sql", "('autumn', 100)", "('autumn')");
    const { body, evidence } = await diagnose({ lab, incident: { ...vouchersIncident, adapter, app }, trace: vouchersTrace, emit: () => {}, concurrency: 2, maxRuns: 50, maxMs: 60_000, execTimeoutMs: 60_000, exact: false });
    assert.deepEqual([body.outcome, body.claim, evidence.counterfactuals.length], ["inconclusive", "none", 0]);
    assert.match(body.problems.join("\n"), /ended with code 1: "the machine has no application to ask: campaigns\.sql failed: psql ended with code 3: ERROR: +VALUES lists must all be the same length"$/m);
    assert.deepEqual(evidence.cleanup.left, []);
  });
});
