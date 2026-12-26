// The contract of adapters, on MOCK: once for the adapter this project began with, and once for one that shares nothing with
// it. The PostgreSQL adapter keeps the same contract in test/postgres.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { diagnose } from "../../src/causal/diagnosis.ts";
import type { Lab } from "../../src/causal/lab.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";
import { VirtaxLab } from "../../src/providers/virtax/virtax-lab.ts";
import { keepsTheContract } from "../support/adapter-contract.ts";
import { ROOT } from "../support/index.ts";
import { inventory } from "../support/simulated-cluster.ts";
import { simulatedMachines } from "../support/simulated-machines.ts";
import { tallyAdapter, tallyIncident, tallyTrace } from "../support/tally/tally.ts";

const event = (action: string, args = {}) => ({ id: "x", action, deps: [], args });

keepsTheContract({
  name: "suspended tasks, as in V2", incident: incidentOf("checkout"), trace: readTrace(tracePath("checkout")), witness: ["e03", "e06", "e09"],
  impossible: event("payment.times-out", { order: "O-9999" }), verdicts: ["fixes", "does-not-fix", "does-not-fix", "regression"], lab: () => new MockLab(),
});

keepsTheContract({
  name: "an independent one", incident: tallyIncident, trace: tallyTrace, witness: ["t2", "t4", "t5"],
  impossible: event("writes", { name: "Zoe" }), verdicts: ["fixes", "does-not-fix"], lab: () => new MockLab(tallyAdapter),
});

test("neither the search, the diagnosis nor the labs name an adapter or an application", () => {
  for (const path of ["src/causal/search.ts", "src/causal/trace.ts", "src/causal/diagnosis.ts", "src/providers/virtax/virtax-lab.ts", "src/providers/mock/rebuilt-lab.ts", "src/providers/container/container-lab.ts"]) {
    assert.doesNotMatch(readFileSync(join(ROOT, path), "utf8"), /http-postgres"|adapters\/|\borders\b.*incident|tally|psql|pg_/i, path);
  }
});

const settings = { emit: () => {}, concurrency: 1, maxRuns: 50, maxMs: 30_000, execTimeoutMs: 10_000, exact: false };

test("a lab made for one kind of application is refused for another before it makes anything", async () => {
  let started = 0;
  class Counting extends MockLab {
    override async start(...args: Parameters<MockLab["start"]>) {
      started++;
      return await super.start(...args);
    }
  }
  await assert.rejects(diagnose({ lab: new Counting(), incident: tallyIncident, trace: tallyTrace, ...settings }), /tally runs on the adapter tally, and this lab was made for tasks/);
  await assert.rejects(diagnose({ lab: new Counting(tallyAdapter), incident: incidentOf("checkout"), trace: readTrace(tracePath("checkout")), ...settings }), /made for tally/);
  assert.equal(started, 0);
  assert.throws(() => new MockLab(incidentOf("orders").adapter), /MOCK has only Node, and this application needs PostgreSQL 17 as well/);
});

/**
 * SIMULATED forks of memory: rebuilt ones that are made to say what the source says of its process and its continuity. It
 * shows what the diagnosis does with such forks, and with ones that lost something on the way. It captures nothing.
 */
function asIfFromMemory(spoil: (continuity: Record<string, unknown>, branch: string) => void = () => {}): Lab {
  const lab = new MockLab(tallyAdapter);
  let source: any = null;
  return {
    info: lab.info, forks: "memory", adapter: tallyAdapter,
    start: (...args) => lab.start(...args), capture: (...args) => lab.capture(...args), fork: (...args) => lab.fork(...args), release: (name) => lab.release(name), cleanup: () => lab.cleanup(),
    send: async (branch, job, timeoutMs) => {
      const ran = await lab.send(branch, job, timeoutMs);
      const answer = JSON.parse(ran.stdout.slice(ran.stdout.indexOf("{")));
      if (branch.name === "source") source = structuredClone(answer);
      else if (!/^(?:reset|control|intervention)/.test(branch.name)) {
        Object.assign(answer, { instance: source.instance, pid: source.pid });
        answer.before.continuity = { ...source.after.continuity };
        // Left alone, it stays as it is. Otherwise its draft may be gone by now.
        if (job.events.length === 0) answer.after.continuity = { ...source.after.continuity };
        spoil(answer.before.continuity, branch.name);
      }
      return { ...ran, stdout: `REWIND-REPLAY ${job.nonce} ${JSON.stringify(answer)}\n` };
    },
  };
}

test("SIMULATED memory: every fork has to show the source's continuity, and the report counts them", async () => {
  const { body, evidence } = await diagnose({ lab: asIfFromMemory(), incident: { ...tallyIncident, interventions: [] }, trace: tallyTrace, ...settings });
  assert.deepEqual(body.captured!.continuity, ["born", "drafts"]);
  assert.ok(evidence.sourceContinuity!["drafts"]);
  const searched = evidence.counterfactuals.filter(({ purpose }) => !["reset", "control"].includes(purpose));
  assert.equal(new Set(searched.map(({ continuity }) => continuity)).size, 1);
  assert.deepEqual([body.search!.witness, body.search!.confirmed], [["t2", "t4", "t5"], true]);
});

for (const [what, spoil, lost] of [
  ["another transaction", (continuity) => void (continuity["drafts"] = "another one"), /does not carry on what was captured: another drafts/],
  ["no word of one", (continuity) => void delete continuity["drafts"], /another drafts/],
  ["one mark too many", (continuity) => void (continuity["more"] = 1), /another more/],
] satisfies [string, (continuity: Record<string, unknown>) => void, RegExp][]) {
  test(`SIMULATED memory: a fork with ${what} is inconclusive and never a finding`, async () => {
    const { body, evidence } = await diagnose({ lab: asIfFromMemory((continuity, name) => (name === "bystander" ? undefined : spoil(continuity))), incident: tallyIncident, trace: tallyTrace, ...settings });
    assert.deepEqual([body.outcome, body.claim], ["inconclusive", "none"]);
    assert.match(body.problems.join("\n"), lost);
    assert.ok(evidence.counterfactuals.every(({ verdict, startedAsCaptured }) => verdict === "inconclusive" && startedAsCaptured === null));
    assert.deepEqual(evidence.cleanup.left, []);
  });
}

test("SIMULATED machines behind the Virtax SDK: the independent adapter goes through the same lab", async (t) => {
  const { client } = await simulatedMachines(t, {
    lab: new MockLab(tallyAdapter), appOf: (command) => command.at(-1)!, jobOf: (input) => JSON.parse(input.split("\n")[1]!), pretends: "to be the process, with its connections and transactions",
  });
  const lab = new VirtaxLab({ client, cluster: "vendor-fake", image: "registry.example/guest", adapter: tallyAdapter, runId: "tally-1", waitMs: 10_000, retryMs: 2000 });
  const { body } = await diagnose({ lab, incident: tallyIncident, trace: tallyTrace, ...settings, concurrency: 3 });
  assert.deepEqual([body.problems, body.outcome, body.search!.witness, body.provider.live], [[], "diagnosed", ["t2", "t4", "t5"], false]);
  assert.deepEqual(await inventory(client), []);
});
