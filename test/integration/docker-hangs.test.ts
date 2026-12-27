// A Docker that does not answer. The one here is a script of the test's own, first on the PATH of this process alone.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { ContainerLab } from "../../src/providers/container/container-lab.ts";

async function docker(t: TestContext, script: string) {
  const directory = await mkdtemp(join(tmpdir(), "rewindlens-docker-"));
  const path = process.env["PATH"]!;
  process.env["PATH"] = `${directory}${delimiter}${path}`;
  t.after(async () => {
    process.env["PATH"] = path;
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(join(directory, "docker"), `#!/bin/sh\necho "$@" >> "${directory}/asked"\n${script}\n`);
  await chmod(join(directory, "docker"), 0o755);
  return { asked: async () => (await readFile(join(directory, "asked"), "utf8")).trim().split("\n") };
}
const within = async <Result>(ms: number, work: Promise<Result>): Promise<Result> => {
  const started = performance.now();
  const result = await work;
  assert.ok(performance.now() - started < ms, `it took ${Math.round(performance.now() - started)} ms`);
  return result;
};

test("when Docker does not say what there is, the cleanup ends, and says what it does not know", { timeout: 30_000 }, async (t) => {
  await docker(t, "exec sleep 60");
  const { removed, left } = await within(10_000, new ContainerLab({ runId: "run-1", askingMs: 300 }).cleanup());
  assert.deepEqual(removed, []);
  assert.deepEqual(left.map(({ id }) => id), ["what is labelled rewindlens-run=run-1"]);
  assert.match(left[0]!.why, /Docker did not answer within 300 ms/);
});

test("when Docker lists a container and never removes it, the cleanup ends, and the container is in the receipt", { timeout: 30_000 }, async (t) => {
  const { asked } = await docker(t, 'if [ "$1" = ps ]; then echo "abc123 rewindlens-run-1-source"; else exec sleep 60; fi');
  const { removed, left } = await within(10_000, new ContainerLab({ runId: "run-1", askingMs: 300 }).cleanup());
  assert.deepEqual([removed, left], [[], [{ id: "rewindlens-run-1-source", why: "it is still listed after its removal" }]]);
  assert.ok((await asked()).some((line) => line === "rm --force --volumes abc123"));
});
