// How much room a cluster has for a run, by what its workers say, and how many machines a run may have.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Places, roomFor, USUAL_SIZE } from "../../src/providers/virtax/capacity.ts";

const GiB = 1024 ** 3;
const worker = (of: object) => ({ kind: "worker", name: "w", at: "", membership: "serving", health: "alive", placement: "included", cpus: 8, memoryTotal: 32 * GiB, memoryInUse: 0, memoryGiven: 0, poolFree: 1000 * GiB, ...of });
const room = (nodes: object[], machines = 4, size = USUAL_SIZE) => roomFor({ node: { list: async () => nodes } } as never, { ask: async (_: string, work: () => Promise<unknown>) => await work() } as never, size, machines);

test("a worker takes as many as its free memory and its overcommit allow, whichever is less", async () => {
  for (const [of, fits] of [
    [{}, 32],
    [{ memoryInUse: 30 * GiB }, 2],
    // Twice its memory unless the worker says otherwise.
    [{ memoryGiven: 62 * GiB }, 2],
    [{ memoryGiven: 31 * GiB, overcommit: "disabled" }, 1],
    [{ memoryGiven: 47 * GiB, overcommit: 1.5 }, 1],
    [{ memoryGiven: 90 * GiB }, 0],
  ] as const) assert.equal((await room([worker(of)])).fits, fits, JSON.stringify(of));
  assert.equal((await room([worker({ memoryInUse: 31 * GiB }), worker({ memoryInUse: 30 * GiB })])).fits, 3);
});

test("a run is refused only where not even one machine would fit", async () => {
  assert.match((await room([])).impossible!, /no worker that takes machines/);
  assert.match((await room([worker({ health: "dead" }), worker({ placement: "excluded" }), worker({ membership: "draining" }), { kind: "control" }])).impossible!, /no worker that takes machines/);
  assert.match((await room([worker({ memoryInUse: 32 * GiB })])).impossible!, /no worker has room now for one machine with 1 processor and 1024 MiB of memory/);
  assert.match((await room([worker({ cpus: 2 })], 4, { cpus: 4, memoryBytes: GiB })).impossible!, /4 processors/);
  const few = await room([worker({ memoryInUse: 30 * GiB })]);
  assert.deepEqual([few.impossible, few.tight], [null, "2 machines with 1 processor and 1024 MiB of memory fit now, and this run has up to 4 at once"]);
});

test("what a worker does not say is not held against it, and not taken for room", async () => {
  const silent = await room([worker({ cpus: undefined, memoryTotal: undefined, poolFree: undefined })]);
  assert.deepEqual([silent.fits, silent.silent, silent.poolFreeBytes, silent.impossible, silent.tight], [null, 1, null, null, null]);
  const mixed = await room([worker({ memoryInUse: 32 * GiB }), worker({ memoryTotal: undefined })]);
  assert.deepEqual([mixed.fits, mixed.impossible], [0, null]);
});

test("little room in the pool is said, since the disks could fill it", async () => {
  assert.match((await room([worker({ poolFree: 39 * GiB })])).tight!, /39 GiB free, and the disks of 4 machines could take up 40 GiB/);
  assert.equal((await room([worker({ poolFree: 40 * GiB })])).tight, null);
});

test("one machine too many waits for another to go, and not for ever", async () => {
  const places = new Places(2, 300);
  await places.take("one");
  await places.take("two");
  const waiting = places.take("three");
  let there = false;
  void waiting.then(() => (there = true));
  await new Promise((later) => setTimeout(later, 50));
  assert.equal(there, false);
  places.free("one");
  await waiting;
  await assert.rejects(places.take("four"), /four was not made: this run has 2 machines, which is as many as it may have at once, and none of them went within 300 ms/);
  const stop = new AbortController();
  const stopped = places.take("five", stop.signal);
  stop.abort(new Error("Ctrl-C"));
  await assert.rejects(stopped, /^Error: Ctrl-C$/);
  // Nobody who gave up has taken a place.
  places.free("two");
  await places.take("six");
  places.free();
  await Promise.all([places.take("seven"), places.take("eight")]);
});
