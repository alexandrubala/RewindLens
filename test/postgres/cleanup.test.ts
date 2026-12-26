// What a run removes from this computer's Docker, and what it leaves alone. The containers here are made and never started.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { httpPostgres } from "../../src/adapters/http-postgres/adapter.ts";
import { CONTAINER_LABEL, ContainerLab, LOCAL_GUEST_IMAGE } from "../../src/providers/container/container-lab.ts";
import { docker, withoutPostgres } from "../support/containers.ts";
import { ROOT } from "../support/index.ts";

const { adapter, app } = httpPostgres(join(ROOT, "test/support/intruder"));

/** Goes by its own id when the test ends, also when what is tested did not remove it. */
function made(t: TestContext, name: string, label: string): string {
  const id = docker("create", "--pull", "never", "--network", "none", "--name", name, "--label", label, LOCAL_GUEST_IMAGE);
  t.after(() => void docker("rm", "--force", id));
  return id;
}
const there = (id: string) => docker("ps", "--all", "--no-trunc", "--quiet", "--filter", `id=${id}`) === id;

describe("what a run removes", { concurrency: 3, skip: withoutPostgres }, () => {
  test("a container that carries its label, also when it has lost sight of it", async (t) => {
    const runId = `test-${randomUUID().slice(0, 8)}`;
    const names = [`rewindlens-${runId}-lost`, `elsewhere-${runId}`];
    const ids = names.map((name) => made(t, name, `${CONTAINER_LABEL}=${runId}`));
    const { removed, left } = await new ContainerLab({ adapter, runId }).cleanup();
    assert.deepEqual([[...removed].sort(), left], [[...names].sort(), []]);
    assert.deepEqual(ids.map(there), [false, false]);
  });

  test("no container of another run, however much its label or its name is like this one's", async (t) => {
    const runId = `test-${randomUUID().slice(0, 8)}`;
    const others = [made(t, `rewindlens-${runId}x-one`, `${CONTAINER_LABEL}=${runId}x`), made(t, `rewindlens-${runId}-two`, `${CONTAINER_LABEL}=${runId}-`), made(t, `rewindlens-${runId}-three`, "somebody=else")];
    assert.deepEqual(await new ContainerLab({ adapter, runId }).cleanup(), { removed: [], left: [] });
    assert.deepEqual(others.map(there), [true, true, true]);
  });

  test("not the one that had the name first, when its own could not be made for that", async (t) => {
    const runId = `test-${randomUUID().slice(0, 8)}`;
    const other = made(t, `rewindlens-${runId}-one`, "somebody=else");
    const lab = new ContainerLab({ adapter, runId });
    await assert.rejects(lab.start("one", app).then((branch) => lab.release(branch.id)), /already in use|Conflict|ended/i);
    assert.deepEqual((await lab.cleanup()).left, []);
    assert.ok(there(other));
  });
});
