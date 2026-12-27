// The list of what runs may have left behind. It asks, and never removes. Docker is a script here, and the cluster is simulated.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { formatLabelled, labelledOn } from "../../src/providers/leftovers.ts";
import { RUN_LABEL, VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { ROOT, temporary } from "../support/index.ts";
import { simulatedCluster } from "../support/simulated-cluster.ts";

/** A `docker` that writes down what it was asked, and answers with these lines or not at all. */
async function fakeDocker(t: TestContext, answer: string): Promise<{ readonly path: string; readonly asked: () => Promise<string> }> {
  const directory = await temporary(t);
  const log = join(directory, "asked");
  await writeFile(log, "");
  await writeFile(join(directory, "docker"), `#!/bin/sh\necho "$@" >> '${log}'\n${answer}\n`);
  await chmod(join(directory, "docker"), 0o755);
  return { path: directory, asked: () => readFile(log, "utf8") };
}
const leftovers = (path: string, ...args: string[]) =>
  new Promise<{ code: number; output: string }>((resolve) => {
    const { VIRTAX_API: _api, VIRTAX_API_KEY: _key, ...env } = process.env;
    execFile(process.execPath, [join(ROOT, "src/cli.ts"), "leftovers", ...args], { cwd: ROOT, env: { ...env, PATH: path } }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), output: stdout + stderr }));
  });

test("containers are listed by the label of their run, and only asked about", async (t) => {
  const docker = await fakeDocker(t, "echo 'aaa111 rewindlens-run-b-source running run-b'\necho 'bbb222 rewindlens-run-a-fork-1 exited run-a'\necho 'ccc333 rewindlens-run-b-fork-2 running run-b'");
  const { code, output } = await leftovers(`${docker.path}${delimiter}${process.env["PATH"]}`);
  assert.equal(code, 4, output);
  assert.match(output, /3 on this computer carry the label rewindlens-run, of 2 runs\. Nothing was removed, and a run that is still going has some too/);
  assert.match(output, /rewindlens-run=run-a\n {2}container {2}bbb222 {2}rewindlens-run-a-fork-1 {2}exited\nrewindlens-run=run-b\n {2}container {2}aaa111/);
  const asked = (await docker.asked()).trim().split("\n");
  assert.equal(asked.length, 1);
  assert.match(asked[0]!, /^ps --all .*--filter label=rewindlens-run$/);
});

test("nothing found is said, and so is a Docker that is not there", async (t) => {
  const none = await fakeDocker(t, "true");
  const found = await leftovers(`${none.path}${delimiter}${process.env["PATH"]}`, "--provider", "container");
  assert.deepEqual([found.code, found.output.trim()], [0, "Nothing on this computer carries the label rewindlens-run"]);
  const without = await leftovers(await temporary(t));
  assert.equal(without.code, 2, without.output);
  assert.match(without.output, /this needs Docker, and there is no `docker` command here/);
  for (const [args, why] of [[["--provider", "elsewhere"], /takes --provider container or virtax/], [["--provider", "virtax"], /set VIRTAX_API and VIRTAX_API_KEY/]] as const) {
    const refused = await leftovers(none.path, ...args);
    assert.equal(refused.code, 2, refused.output);
    assert.match(refused.output, why);
  }
});

test("on a cluster everything with a run's label is found, of any run, and nothing else, and it all stays", async (t) => {
  const { client } = await simulatedCluster(t);
  const boot = async (runId: string) => await new VirtaxRun({ client, cluster: "vendor-fake", runId }).boot("source", "docker.io/library/node:22-alpine", ["node"]);
  await boot("run-a");
  const machine = await boot("run-b");
  await client.network.create({ name: "somebody-elses", labels: { team: "other" } });
  const before = await labelledOn(client, RUN_LABEL);
  assert.deepEqual([...new Set(before.map(({ run }) => run))].sort(), ["run-a", "run-b"]);
  assert.deepEqual(before.filter(({ run }) => run === "run-b").map(({ type }) => type).sort(), ["disk", "machine", "network"]);
  assert.ok(before.some(({ id, state }) => id === machine.id && state === "running"));
  const text = formatLabelled(before, "the cluster", RUN_LABEL);
  assert.match(text, /^6 on the cluster carry the label forklab-run, of 2 runs/);
  assert.doesNotMatch(text, /somebody-elses/);
  assert.deepEqual(await labelledOn(client, RUN_LABEL), before);
});
