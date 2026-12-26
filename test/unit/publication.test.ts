// What `publish` lets out of a diagnosis, and what makes it let out nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnose } from "../../src/causal/diagnosis.ts";
import { sealDiagnosis, type DiagnosisReport } from "../../src/causal/report.ts";
import { publicationOf } from "../../src/evidence/publication.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";
import { tallyAdapter, tallyIncident, tallyTrace } from "../support/tally/tally.ts";

const { body, evidence } = await diagnose({ lab: new MockLab(tallyAdapter), incident: tallyIncident, trace: tallyTrace, emit: () => {}, concurrency: 4, maxRuns: 100, maxMs: 60_000, execTimeoutMs: 10_000, exact: false });
const info = { id: "run-1", startedAt: "2026-01-01T00:00:00.000Z", durationMs: 1, maxParallel: 4, node: "v22", platform: "test" };
/** Sealed anew, as if the run had come out like that. */
const sealed = (changes: { body?: object; evidence?: object } = {}): DiagnosisReport => sealDiagnosis(info, { ...body, ...changes.body }, { ...evidence, ...changes.evidence });

test("the finding and the counts get out, and nothing that names a process or a branch", () => {
  const report = sealed();
  const publication = publicationOf(report);
  assert.equal(publication.source.digest, report.digest);
  assert.deepEqual(publication.search!.witness, ["t2", "t4", "t5"]);
  assert.equal(publication.replays.length, evidence.counterfactuals.length);
  assert.deepEqual([publication.provider.live, publication.forks, publication.branches.inTheSourcesProcess], [false, "rebuilt", 0]);
  const text = JSON.stringify(publication);
  const names = evidence.counterfactuals.flatMap(({ branch, instance }) => [branch.id, instance]).filter((name) => name !== null);
  assert.ok(names.length > 20 && evidence.sourceInstance!.length > 20);
  for (const name of [...names, evidence.sourceInstance!, ...Object.values(evidence.sourceContinuity!).map(String)]) assert.ok(!text.includes(name), name);
});

test("a field that nobody named here does not get out", () => {
  assert.doesNotMatch(JSON.stringify(publicationOf(sealed({ body: { secret: "canary-value" }, evidence: { note: "canary-value" } }))), /canary/);
});

for (const [what, changes, why] of [
  ["a report that something was changed in", null, /does not match its digests/],
  ["a run that left something behind", { evidence: { cleanup: { removed: [], left: [{ id: "x", why: "held" }] } } }, /left something behind/],
  ["an address in a problem", { body: { problems: ["no answer from 10.20.30.40"] } }, /an IPv4 address/],
  ["a path in one", { body: { problems: ["cannot read /Users/somebody/key"] } }, /a path on somebody's computer/],
  ["a token in one", { body: { problems: ["Bearer abcdefghijkl"] } }, /looks like a token/],
  ["the id of the source in one", { body: { problems: [`lost ${evidence.sourceInstance!.slice(0, 36)}`] } }, /a UUID|name of a machine/],
  ["a value of its continuity in one", { body: { problems: [`began ${evidence.sourceContinuity!["born"]}`] } }, /name of a machine, a process or a cluster/],
] satisfies [string, object | null, RegExp][]) {
  test(`nothing is published of ${what}`, () => {
    const report = changes === null ? { ...sealed(), body: { ...body, claim: "global-minimum" as const } } : sealed(changes);
    assert.throws(() => publicationOf(report), (error: Error) => error.message.startsWith("nothing was published: ") && why.test(error.message));
  });
}
