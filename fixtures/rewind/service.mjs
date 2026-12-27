// Runs inside a machine as its own command. It hosts one synthetic application and is that application's scheduler.
//
// All state is in this process: the application's data, and its unfinished work as suspended async functions. Nothing
// here writes a file or arms a timer. An application that waits for something, such as a payment's answer, waits for a
// key, and goes on only when an event wakes that key. One event at a time is applied and played out before the next. When
// several tasks are awake at once, a generator started from the job's seed picks who goes first. So the same state, the
// same events and the same seed always give the same history.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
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

/** A trace takes at most 1 MiB, and an application 120 KiB. */
const MOST_JOB_BYTES = 4 * 1024 * 1024;

/** Reads one job, or says what is wrong with it. */
function jobOf(text) {
  const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
  let job;
  try {
    job = JSON.parse(text);
  } catch {
    throw new Error("it is not JSON");
  }
  const { nonce, seed, events, patch, onInapplicable } = isRecord(job) ? job : {};
  if (typeof nonce !== "string" || nonce === "" || nonce.length > 100) throw new Error("it has no nonce");
  if (!Number.isInteger(seed)) throw new Error("it has no seed");
  if (!Array.isArray(events) || !events.every((event) => isRecord(event) && typeof event.id === "string" && typeof event.action === "string" && isRecord(event.args))) throw new Error("an event needs an id, an action and its arguments");
  if (patch !== null && typeof patch !== "string") throw new Error("its patch is neither a text nor null");
  if (onInapplicable !== "stop" && onInapplicable !== "skip") throw new Error("it does not say what to do about an event that cannot happen");
  return { nonce, seed, events, patch, onInapplicable };
}

/**
 * Why a request is not taken for a job, before a byte of what it carries is read, or null. A job can bring code. So nothing
 * that a web page can send is one, and with a secret only who knows it can hand one over.
 */
export function refusalOf({ method, url, headers }, secret) {
  if (method !== "POST") return [405, "a job is sent with POST"];
  if (url !== "/") return [404, "there is nothing here"];
  if (headers.origin !== undefined) return [403, "no web page can send a job"];
  if (secret !== null) {
    const [given, wanted] = [headers.authorization ?? "", `Bearer ${secret}`].map((text) => createHash("sha256").update(text).digest());
    if (!timingSafeEqual(given, wanted)) return [401, "this service takes jobs from whoever started it alone"];
  }
  if (headers["content-type"] !== "application/json") return [415, "a job is sent as application/json"];
  if (Number(headers["content-length"] ?? 0) > MOST_JOB_BYTES) return [413, `a job takes at most ${MOST_JOB_BYTES} bytes`];
  return null;
}

/** The whole body of a request, or null as soon as it is longer than `most`. */
const bodyOf = (request, most) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > most) resolve(null);
      else chunks.push(chunk);
    });
    request.on("error", reject);
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

export function serveJobs(service, secret) {
  return createServer(async (request, response) => {
    const answer = (code, value) => {
      response.writeHead(code, { "content-type": "application/json", connection: "close", ...(code === 405 ? { allow: "POST" } : {}) });
      // What is refused is not listened to any longer, however much is still to come.
      response.end(JSON.stringify(value), () => void (request.complete || request.destroy()));
    };
    try {
      const refusal = refusalOf(request, secret);
      if (refusal !== null) return answer(refusal[0], { error: refusal[1] });
      const text = await bodyOf(request, MOST_JOB_BYTES);
      if (text === null) return answer(413, { error: `a job takes at most ${MOST_JOB_BYTES} bytes` });
      let job;
      try {
        job = jobOf(text);
      } catch (error) {
        return answer(400, { error: `this is no job: ${error.message}` });
      }
      answer(200, await service.run(job));
    } catch (error) {
      answer(500, { error: String(error?.message ?? error) });
    }
  });
}

const [, port, source, locked] = process.argv;
if (/^\d+$/.test(port ?? "") && source !== undefined) {
  // Whoever starts this where others can reach the loopback interface too, says so and gives a secret on standard input. It is
  // in no command, no environment and no output, and taken away before the application is there.
  const secret = locked === "locked" ? await globalThis.rewindSecret : null;
  delete globalThis.rewindSecret;
  if (secret !== null && !/^[0-9a-f]{64}$/.test(secret ?? "")) throw new Error("no secret came in, and this service was to have one");
  const server = serveJobs(await createService(source), secret);
  server.listen(Number(port), "127.0.0.1", () => console.log(JSON.stringify({ listening: server.address().port })));
}
