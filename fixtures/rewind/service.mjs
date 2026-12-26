// Runs inside a machine as its own command. It hosts one synthetic application and is that application's scheduler.
//
// All state is in this process: the application's data, and its unfinished work as suspended async functions. Nothing
// here writes a file or arms a timer. An application that waits for something, such as a payment's answer, waits for a
// key, and goes on only when an event wakes that key. One event at a time is applied and played out before the next. When
// several tasks are awake at once, a generator started from the job's seed picks who goes first. So the same state, the
// same events and the same seed always give the same history.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

const MOST_STEPS = 10_000;

class Inapplicable extends Error {}

const load = (source) => import(`data:text/javascript,${encodeURIComponent(source)}`);

/** mulberry32. Picks a whole number below `count`. */
function picker(seed) {
  let state = seed >>> 0;
  return (count) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * count);
  };
}

/** `identity` is drawn when the process starts. A process that started again, and did not carry on, has another one. */
export async function createService(source, identity = { instance: randomUUID(), pid: process.pid }) {
  const app = await load(source);
  let { actions } = app;
  const state = app.initialState();
  const waiting = [];
  const awake = [];
  let step = { resumed: [], notes: [] };
  let crash = null;

  const context = {
    state,
    note: (text) => void step.notes.push(text),
    /** Says that the event cannot happen now. Has to come before the action changes anything. */
    refuse: (why) => {
      throw new Inapplicable(why);
    },
    /** Wakes every task that waits for the key. An event that has nobody to wake cannot have happened, unless it says so. */
    wake: (key, value, { idle = false } = {}) => {
      const woken = waiting.filter((each) => each.key === key);
      if (woken.length === 0 && !idle) throw new Inapplicable(`nothing was waiting for ${key}`);
      for (const each of woken) {
        waiting.splice(waiting.indexOf(each), 1);
        awake.push({ ...each, value });
      }
      return woken.length;
    },
    /** Starts unfinished work. It runs until it first waits, and `wait` suspends it until its key is woken. */
    task: (name, work) => {
      const wait = (key) => new Promise((resume) => waiting.push({ key, task: name, resume }));
      work(wait).catch((error) => {
        crash ??= `${name}: ${error?.stack ?? error}`;
      });
    },
  };

  const look = () => ({
    state: structuredClone(app.observe(state)),
    waiting: waiting.map(({ key, task }) => ({ key, task })),
  });

  /** Lets every promise run out, then wakes one task, and so on until nobody is awake. */
  async function playOut(pick) {
    for (let count = 0; ; count++) {
      await new Promise(setImmediate);
      if (crash !== null || awake.length === 0) return;
      if (count === MOST_STEPS) throw new Error(`still busy after ${MOST_STEPS} steps`);
      const [next] = awake.splice(pick(awake.length), 1);
      step.resumed.push(next.task);
      next.resume(next.value);
    }
  }

  async function run({ nonce, seed, events, patch, onInapplicable }) {
    const before = look();
    const steps = [];
    // Changes the code and keeps the state, as a hot patch does. Work that is already suspended goes on in the old code.
    if (patch !== null) ({ actions } = await load(patch));
    const pick = picker(seed);
    for (const { id, action, args } of events) {
      step = { id, action, applied: true, why: null, resumed: [], notes: [] };
      steps.push(step);
      try {
        if (!Object.hasOwn(actions, action)) throw new Inapplicable(`the application knows no action ${action}`);
        actions[action](context, args);
        await playOut(pick);
      } catch (error) {
        if (error instanceof Inapplicable) Object.assign(step, { applied: false, why: error.message });
        else crash ??= `${id}: ${error?.stack ?? error}`;
      }
      if (crash !== null || (!step.applied && onInapplicable === "stop")) break;
    }
    return { nonce, ...identity, before, steps, crash, after: look() };
  }

  // One job at a time, whoever asks.
  let last = Promise.resolve();
  return { run: (job) => (last = last.then(() => run(job))) };
}

const [, port, source] = process.argv;
if (/^\d+$/.test(port ?? "") && source !== undefined) {
  const service = await createService(source);
  const server = createServer((request, response) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (text += chunk));
    request.on("end", async () => {
      const answer = (code, value) => {
        response.writeHead(code, { "content-type": "application/json", connection: "close" });
        response.end(JSON.stringify(value));
      };
      try {
        answer(200, await service.run(JSON.parse(text)));
      } catch (error) {
        answer(500, { error: String(error?.message ?? error) });
      }
    });
  });
  server.listen(Number(port), "127.0.0.1", () => console.log(JSON.stringify({ listening: server.address().port })));
}
