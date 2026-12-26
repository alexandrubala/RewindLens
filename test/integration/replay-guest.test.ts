// The service that hosts an application inside a machine, here as an object in this process. No machine, no fork.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createService } from "../support/simulated-applications.ts";
import { ROOT } from "../support/index.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const event = (action: string, args = {}, id = action) => ({ id, action, deps: [], args });
const job = (events: ReturnType<typeof event>[], changes = {}) => ({ nonce: "n", seed: 1, events, patch: null, onInapplicable: "stop" as const, ...changes });

const QUEUE = `
  export const initialState = () => ({ done: [] });
  export const observe = (state) => state;
  export const actions = {
    queue: ({ state, task }, { name }) => task(name, async (wait) => { await wait("go"); state.done.push(name); await wait("end"); state.done.push(name + "!"); }),
    go: ({ wake }) => wake("go"),
    end: ({ wake }) => wake("end"),
    late: ({ task }) => task("late", async (wait) => { await wait("go"); throw new Error("late failure"); }),
    now: () => { throw new Error("failure at once"); },
    add: ({ state }) => state.done.push("old"),
  };
`;
const queued = ["a", "b", "c", "d", "e"].map((name) => event("queue", { name }, name));

test("the same events and seed give the same history, and another seed another order", async () => {
  const play = async (seed: number) => (await (await createService(QUEUE)).run(job([...queued, event("go"), event("end")], { seed }))) as any;
  const orders = new Set<string>();
  for (let seed = 0; seed < 12; seed++) {
    const [one, two] = [await play(seed), await play(seed)];
    assert.notEqual(one.instance, two.instance);
    assert.deepEqual([one.steps, one.after], [two.steps, two.after]);
    assert.deepEqual([...one.after.state.done].sort(), ["a", "a!", "b", "b!", "c", "c!", "d", "d!", "e", "e!"]);
    assert.deepEqual(one.steps.at(-2).resumed, one.after.state.done.slice(0, 5));
    orders.add(one.after.state.done.join());
  }
  assert.ok(orders.size > 6);
});

test("work stays suspended between jobs, and an event with nobody to wake cannot happen", async () => {
  const service = await createService(QUEUE);
  const first = await service.run(job([event("queue", { name: "a" })]));
  assert.deepEqual(first.after, { state: { done: [] }, waiting: [{ key: "go", task: "a" }] });
  const second = await service.run(job([event("end"), event("go")]));
  assert.deepEqual(second.steps.map(({ id, applied, why }: any) => [id, applied, why]), [["end", false, "nothing was waiting for end"]]);
  assert.deepEqual(second.after, first.after);
  const third = await service.run(job([event("end"), event("go"), event("unheard-of")], { onInapplicable: "skip" }));
  assert.deepEqual(third.steps.map(({ applied }: any) => applied), [false, true, false]);
  assert.deepEqual(third.after, { state: { done: ["a"] }, waiting: [{ key: "end", task: "a" }] });
  assert.deepEqual([third.instance, third.before], [first.instance, first.after]);
});

test("what the application throws is reported, at once and from suspended work", async () => {
  const at = await (await createService(QUEUE)).run(job([event("now"), event("add")]));
  assert.match(at.crash, /failure at once/);
  assert.equal(at.steps.length, 1);
  const late = await (await createService(QUEUE)).run(job([event("late"), event("go"), event("add")]));
  assert.match(late.crash, /late: Error: late failure/);
  assert.equal(late.steps.length, 2);
});

test("a patch changes the code, keeps the state, and does not reach work that is suspended already", async () => {
  const service = await createService(QUEUE);
  await service.run(job([event("queue", { name: "a" }), event("add")]));
  const patch = QUEUE.replace('state.done.push("old")', 'state.done.push("new")').replaceAll('name + "!"', 'name + "?"');
  const { after } = await service.run(job([event("add"), event("queue", { name: "b" }), event("go"), event("end")], { patch, seed: 3 }));
  assert.deepEqual([...after.state.done].sort(), ["a", "a!", "b", "b?", "new", "old"]);
});

test("neither the service nor an application writes a file, arms a timer or keeps state outside its own object", () => {
  for (const path of ["fixtures/rewind/service.mjs", "fixtures/incidents/checkout/app.mjs", "fixtures/incidents/inventory/app.mjs"]) {
    const source = readFileSync(join(ROOT, path), "utf8");
    assert.doesNotMatch(source, /node:fs|setTimeout|setInterval|Date\.now|Math\.random|performance\./, path);
  }
});
