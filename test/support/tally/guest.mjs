// TEST ONLY. A guest that has nothing in common with those in fixtures/: no scheduler, no tasks, no modules. It keeps a
// board of numbers that are being changed, takes one line of JSON over a plain socket, and answers with one. It is here to
// show that the labs, the diagnosis and the search know nothing about what runs behind an adapter.
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";

const [, port, source] = process.argv;
const instance = randomUUID();
const born = process.hrtime.bigint().toString();
let rule = parse(source);
const board = { score: 0, done: [] };
const drafts = new Map();

/** The "application" is one word. */
function parse(text) {
  if (text !== "write what was worked out" && text !== "add to what is there") throw new Error("no such rule");
  return text;
}

const look = () => ({
  state: structuredClone(board),
  waiting: [...drafts].map(([name, { read }]) => ({ key: name, task: `${name} has read ${read}` })),
  continuity: { born, drafts: [...drafts.values()].map(({ id }) => id).join(" ") || null },
});

const actions = {
  reads: ({ name, adds }) => (drafts.has(name) ? `${name} is at it already` : void drafts.set(name, { read: board.score, adds, id: randomUUID() })),
  writes: ({ name }) => {
    const draft = drafts.get(name);
    if (draft === undefined) return `${name} has read nothing`;
    drafts.delete(name);
    board.score = rule === "add to what is there" ? board.score + draft.adds : draft.read + draft.adds;
    board.done.push([name, draft.adds]);
  },
  coughs: () => {},
};

function run({ nonce, events, patch, onInapplicable }) {
  const before = look();
  if (patch !== null) rule = parse(patch);
  const steps = [];
  for (const { id, action, args } of events) {
    const why = actions[action]?.(args) ?? null;
    steps.push({ id, action, applied: why === null, why, resumed: [], notes: [] });
    if (why !== null && onInapplicable === "stop") break;
  }
  return { nonce, instance, pid: process.pid, before, steps, crash: null, after: look() };
}

const server = createServer((socket) => {
  let text = "";
  socket.setEncoding("utf8").on("data", (chunk) => {
    text += chunk;
    if (!text.endsWith("\n")) return;
    try {
      socket.end(JSON.stringify(run(JSON.parse(text))));
    } catch (error) {
      socket.end(`!${error.message}`);
    }
  });
});
server.listen(Number(port), "127.0.0.1", () => console.log(JSON.stringify({ listening: server.address().port })));
