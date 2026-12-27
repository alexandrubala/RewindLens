// SIMULATED. What a machine holds is read within limits, whatever ran in it. The files are those of the vendor's fake.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { sha256 } from "../../src/core/canonical.ts";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { manifestIn, TREE_LIMITS, type TreeLimits } from "../../src/providers/virtax/guest-files.ts";
import { VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";

const SOON = { timeout: 30_000 };

async function filled(t: TestContext, files: Record<string, string | null | { readonly link: string }>) {
  const cluster = await faultyCluster(t);
  const run = new VirtaxRun({ client: cluster.client, cluster: "vendor-fake", runId: "run-1", waitMs: 5000 });
  const machine = await run.boot("source", DEFAULT_IMAGE, ["sleep", "infinity"]);
  const there = cluster.fake.files(machine.id);
  const modified = { seconds: 0, nanos: 0 };
  for (const [path, held] of Object.entries(files)) {
    const type = held === null ? "ENTRY_TYPE_DIRECTORY" : typeof held === "string" ? "ENTRY_TYPE_FILE" : "ENTRY_TYPE_SYMLINK";
    there.set(path, { type, mode: 0o644, modified, ...(typeof held === "string" ? { bytes: Buffer.from(held) } : held === null ? {} : { symlink: Buffer.from(held.link) }) } as never);
  }
  const read = (limits: Partial<TreeLimits> = {}) => manifestIn(cluster.client, run, machine, "/forklab", { user: "root" }, { ...TREE_LIMITS, ...limits });
  return { ...cluster, read };
}
const TREE = { "/forklab/a.txt": "one", "/forklab/deep": null, "/forklab/deep/er": null, "/forklab/deep/er/b.txt": "two!" };

test("every file is there by its digest, and exactly at a limit nothing is refused", SOON, async (t) => {
  const { read } = await filled(t, TREE);
  const { entries } = await read({ depth: 3, entries: 4, fileBytes: 4, totalBytes: 7 });
  assert.deepEqual(entries, [{ path: "a.txt", type: "file", size: 3, sha256: sha256("one") }, { path: "deep/er/b.txt", type: "file", size: 4, sha256: sha256("two!") }]);
});

test("one more than a limit gives no manifest at all, and says which limit it was", SOON, async (t) => {
  const { read } = await filled(t, TREE);
  await assert.rejects(read({ depth: 2 }), /directories are more than 2 deep/);
  await assert.rejects(read({ entries: 3 }), /there are more than 3 of them/);
  await assert.rejects(read({ fileBytes: 3 }), /deep\/er\/b\.txt has more than the 3 bytes/);
  await assert.rejects(read({ totalBytes: 6 }), /deep\/er\/b\.txt has more than the 3 bytes/);
  await assert.rejects(read({ ms: 0 }), /it took longer than 0 ms/);
});

test("a file that is too large by what the machine says of it is not asked for", SOON, async (t) => {
  const { read, calls } = await filled(t, { "/forklab/big": "x".repeat(5000) });
  await assert.rejects(read({ fileBytes: 4999 }), /big has more than the 4999 bytes/);
  assert.ok(!calls.arrived.includes("Fs.Read"));
});

test("a directory with far too many names is cut off while it is sent", SOON, async (t) => {
  const { read, heardOf } = await filled(t, Object.fromEntries(Array.from({ length: 50_000 }, (_, n) => [`/forklab/${n}`, ""])));
  await assert.rejects(read({ entries: 100 }), /there are more than 100 of them/);
  assert.ok(await heardOf("Fs.List"));
});
