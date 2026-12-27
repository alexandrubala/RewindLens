// The agent for PostgreSQL hides its command behind a title and gives up root before the application is asked for anything. So the look
// inside a machine cannot find it as it finds any other command. Here is how it does, with the real agent in a real Linux, where root
// has every right and where it has few. What a fork of a memory has of it only a cluster shows.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, test, type TestContext } from "node:test";
import { httpPostgres } from "../../src/adapters/http-postgres/adapter.ts";
import { happens } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { LOCAL_GUEST_IMAGE } from "../../src/providers/container/container-lab.ts";
import type { ExecResult } from "../../src/providers/provider.ts";
import { assertClean, questionFor, type Held, type Process } from "../../src/providers/virtax/inside.ts";
import { docker, withoutPostgres } from "../support/containers.ts";
import { ROOT } from "../support/index.ts";

const CANARY = "canary-value-that-must-not-show";
const { adapter, app } = incidentOf("orders");
const COMMAND = adapter!.serve(8080, app);
const NAMES = { host: "forklab-source", startedAs: "forklab-source" };
const ENV = { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", LANG: "en_US.utf8" };
/** What the lab on this computer leaves root of its rights, and what root has in a machine of its own. */
const FEW = ["--cap-drop", "ALL", "--cap-add", "CHOWN", "--cap-add", "SETUID", "--cap-add", "SETGID", "--security-opt", "no-new-privileges"];
const ALL = ["--cap-add", "ALL"];

const heldFor = (command: readonly string[] = COMMAND, names: Held["names"] = NAMES, process?: Process): Held =>
  ({ asked: { command, env: ENV, workdir: "/", user: null, stopSignal: null }, names, ...(process === undefined ? {} : { process }) });

interface Started {
  readonly rights?: readonly string[];
  readonly command?: readonly string[];
  readonly host?: string;
  /** For the machine's own command alone. What is run in it later does not get them. */
  readonly env?: Readonly<Record<string, string>>;
  readonly without?: readonly string[];
}

function machine(t: TestContext, { rights = FEW, command = COMMAND, host = NAMES.host, env = {}, without = [] }: Started = {}): string {
  const own = ["env", ...without.flatMap((name) => ["--unset", name]), ...Object.entries({ container: "docker", ...env }).map(([name, value]) => `${name}=${value}`)];
  const id = docker("run", "--detach", "--rm", "--init", "--pull", "never", "--network", "none", "--hostname", host, ...rights, LOCAL_GUEST_IMAGE, ...own, ...command);
  t.after(() => void docker("rm", "--force", id));
  return id;
}

/** Until it takes jobs. By then it has its title, and is root no more. */
async function listening(id: string): Promise<string> {
  for (const until = performance.now() + 60_000; !docker("logs", id).includes('{"listening":'); await sleep(100)) assert.ok(performance.now() < until, docker("logs", id));
  return id;
}

function inside(id: string, command: readonly string[], input: string, ...more: string[]): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn("docker", ["exec", "--interactive", ...more, id, ...command], { stdio: ["pipe", "pipe", "pipe"] });
    let [stdout, stderr] = ["", ""];
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr, timedOut: false, signal: null }));
    child.stdin.on("error", () => {}).end(input);
  });
}

/** `patiently` is how a run asks. Otherwise it is asked once, since what is wrong here stays so. */
const look = async (id: string, held: Held = heldFor(), patiently = false): Promise<Process | null> =>
  await assertClean("one", held, async (command, { input }) => await inside(id, command, patiently ? input : JSON.stringify({ ...JSON.parse(input), readyMs: 0 })));
const refuses = async (work: Promise<unknown>, why: RegExp, what?: string) =>
  await assert.rejects(work, ({ message }: Error) => (assert.match(message, why, what), assert.ok(!message.includes(CANARY), "a value was repeated"), true), what);

const NOT_FOUND = /its own command was not found in it/;
const ANOTHER = /its own command is another process than the one that was looked at when it was started/;

describe("the agent for PostgreSQL, once it has its title and is root no more", { concurrency: 3, skip: withoutPostgres }, () => {
  for (const [rights, given, reads] of [["few rights", FEW, false], ["every right", ALL, true]] as const) {
    test(`is found where root has ${rights}: while it starts, afterwards, and by whoever looks for the first time then. It is one process each time`, async (t) => {
      const id = machine(t, { rights: given });
      const first = await look(id, heldFor(), true);
      assert.ok(first !== null && first.pid > 1 && first.start > 0);
      await listening(id);
      // As the application sees it, and as root does. This is why it cannot be found by its command, and why it is asked.
      const seen = await inside(id, ["sh", "-c", `tr -d '\\0' < /proc/${first.pid}/cmdline; echo; grep Uid /proc/${first.pid}/status; cat /proc/${first.pid}/environ > /dev/null 2>&1 && echo open || echo closed`], "");
      assert.deepEqual(seen.stdout.trim().split("\n"), ["rewind-agent", "Uid:\t901\t901\t901\t901", reads ? "open" : "closed"]);
      assert.deepEqual(await look(id), first);
      assert.deepEqual(await look(id, heldFor(COMMAND, NAMES, first)), first);
      for (const process of [{ ...first, start: first.start + 1 }, { ...first, pid: first.pid + 1 }]) await refuses(look(id, heldFor(COMMAND, NAMES, process)), ANOTHER);
      // The same agent with another application in its command, and a program that is not the agent and would be found by its command alone.
      await refuses(look(id, heldFor(COMMAND.with(-1, `${COMMAND.at(-1)} `))), NOT_FOUND);
      await refuses(look(id, heldFor(COMMAND.with(3, `${COMMAND[3]} `))), NOT_FOUND);
      // Nobody is asked where the question does not say that it is the agent.
      const plain = async (command: readonly string[], { input }: { readonly input: string }) => await inside(id, command, JSON.stringify({ ...JSON.parse(input), readyMs: 0, agent: false }));
      await refuses(assertClean("one", heldFor(), plain), NOT_FOUND);
    });
  }

  test("says which variables it was started with that nobody gave it, by name and never by value", async (t) => {
    const own = (name: string, known: boolean) => new RegExp(`not used: its own command was started with 1 variable that neither its image nor this program gave it: ${name}${known ? " with another value than it should have" : ""}\\. No value is shown`);
    await Promise.all(([
      [{ env: { REGION: CANARY } }, own("REGION", false)],
      [{ env: { REGION: CANARY }, rights: ALL }, own("REGION", false)],
      [{ env: { container: CANARY } }, own("container", true)],
      [{ env: { HOSTNAME: CANARY } }, own("HOSTNAME", true)],
      [{ env: { SYSTEMD_IGNORE_CHROOT: "1" } }, own("SYSTEMD_IGNORE_CHROOT", false)],
      [{ without: ["HOSTNAME"] }, /its own command was not started with the one name that a machine gives it/],
    ] as [Started, RegExp][]).map(async ([started, why]) => await refuses(look(await listening(machine(t, started))), why, JSON.stringify(started))));
  });

  test("in a machine called otherwise than the one it was started in, as in a fork: the two names that the run gave, each in its place", async (t) => {
    const FORK = { host: "forklab-fork-a", startedAs: NAMES.host };
    const id = await listening(machine(t, { host: FORK.host, env: { HOSTNAME: NAMES.host } }));
    assert.notEqual(await look(id, heldFor(COMMAND, FORK)), null);
    await refuses(look(id, heldFor(COMMAND, { host: FORK.host, startedAs: FORK.host })), /HOSTNAME with another value/);
    await refuses(look(id, heldFor(COMMAND, { host: FORK.host, startedAs: "forklab-neighbour" })), /HOSTNAME with another value/);
    await refuses(look(id, heldFor(COMMAND, NAMES)), /its kernel has another name/);
  });

  test("an application that takes its title, listens in its place or asks in the name of the look gets nowhere, and is not taken for it", async (t) => {
    const intruder = httpPostgres(join(ROOT, "test/support/intruder"));
    const command = intruder.adapter.serve(8080, intruder.app);
    const id = await listening(machine(t, { command }));
    const first = await look(id, heldFor(command));
    const job = async (...tries: string[]) => {
      const asked = { nonce: randomUUID(), seed: 1, events: happens(tries.map((what) => ["tried", { what }] as const)), patch: null, onInapplicable: "stop" as const };
      const { stdout, stderr } = await inside(id, intruder.adapter.ask, intruder.adapter.question(8080, asked));
      const { after, instance } = JSON.parse(/^REWIND-REPLAY \S+ (.*)$/m.exec(stdout)?.[1] ?? assert.fail(stderr)) as { after: { state: { answers: { body: unknown }[] }; continuity: Record<string, unknown> }; instance: string };
      const marks = Object.fromEntries(Object.entries(after.continuity).filter(([name]) => !name.endsWith("last-statement-began")));
      return { answers: after.state.answers.map(({ body }) => body), instance, marks };
    };
    const before = await job();
    const { answers } = await job("take-the-agents-title", "ask-for-the-agents-variables", "answer-in-the-agents-place", "read-the-agents-files", "which-files-it-was-given");
    assert.deepEqual(answers, [{ got: "rewind-agent" }, { refused: "EACCES" }, { refused: "EACCES" }, { refused: "EACCES" }, { got: [] }]);
    const titled = docker("exec", id, "sh", "-c", "for p in /proc/[0-9]*; do [ \"$(tr -d '\\0' < $p/cmdline 2>/dev/null)\" = rewind-agent ] && grep Uid $p/status | cut -f2; done; true").split("\n").sort();
    assert.deepEqual(titled, ["901", "902"], "two have the title now, and one of them is the application");
    assert.deepEqual(await look(id, heldFor(command, NAMES, first!)), first);
    assert.deepEqual(await look(id, heldFor(command)), first);
    const { instance, marks } = await job();
    assert.deepEqual({ instance, marks }, { instance: before.instance, marks: before.marks }, "a look changes nothing");
  });

  test("tells nobody but its own user, takes no other question, and has no value in its answer", async (t) => {
    const id = await listening(machine(t, { env: { REGION: CANARY } }));
    const code = `const { request } = await import("node:http"); let body = ""; for await (const part of process.stdin) body += part;
const sent = request({ socketPath: "/var/lib/rewind/control/agent.sock", method: "POST", path: "/variables", agent: false }, (r) => { let t = ""; r.on("data", (c) => (t += c)).on("end", () => console.log(r.statusCode, t)); });
sent.on("error", (e) => console.log(e.code)); sent.end(body);`;
    const ask = async (question: unknown, user = "rewind") => (await inside(id, ["node", "--input-type=module", "-e", code], typeof question === "string" ? question : JSON.stringify(question), "--user", user)).stdout.trim();
    const right = { nonce: "n-1", exact: { ...ENV, HOSTNAME: "another" }, forms: { HOME: "^/(?:root)?$" } };
    const [, said] = /^200 (.*)$/.exec(await ask(right)) ?? assert.fail();
    const { pid, start, ...rest } = JSON.parse(said!) as { pid: number; start: number };
    assert.ok(pid > 1 && start > 0);
    const some = [{ name: "HOSTNAME", known: true }, { name: "REGION", known: false }, { name: "container", known: false }];
    const { found, ...others } = rest as unknown as { found: { count: number; some: { name: string }[] } };
    assert.deepEqual({ ...found, some: found.some.toSorted((one, other) => (one.name < other.name ? -1 : 1)) }, { count: 3, some });
    assert.deepEqual(others, { nonce: "n-1", command: questionFor(heldFor()).command, named: true });
    for (const value of [CANARY, NAMES.host, ENV.PATH, "docker"]) assert.ok(!said!.includes(value), "a value was repeated");
    for (const user of ["rewind-app", "postgres", "nobody"]) assert.equal(await ask(right, user), "EACCES", user);
    for (const wrong of ["{", "[]", "null", { ...right, nonce: "a b" }, { ...right, exact: undefined }, { ...right, forms: [] }, { ...right, forms: { HOME: 1 } }, { ...right, forms: { HOME: `(${CANARY}` } }]) {
      assert.equal(await ask(wrong), '400 {"error":"this is no question about variables"}', JSON.stringify(wrong));
    }
    assert.match(await ask("x".repeat(3 * 1024 * 1024)), /^413 /);
  });
});

/** Plays the agent, all of it right but for what it is told to have wrong. The word of whoever is not the agent has to count for nothing. */
const IMPOSTOR = `const { title, socket, say, other } = JSON.parse(process.argv[1]);
const { readFileSync } = require("node:fs");
process.umask(0);
if (title !== null) process.title = title;
const startOf = (pid) => Number(readFileSync("/proc/" + pid + "/stat", "utf8").split(") ").at(-1).split(" ")[19]);
const start = startOf("self");
if (other) Object.assign(say, { pid: other, start: startOf(other) });
if (socket === null) setInterval(() => console.log(process.pid), 100); else
require("node:http").createServer((asked, answer) => {
  let text = "";
  asked.on("data", (part) => (text += part)).on("end", () => {
    const right = { nonce: JSON.parse(text).nonce, pid: process.pid, start, named: true, found: { count: 0, some: [] } };
    answer.end(JSON.stringify({ ...right, ...say, ...(say.later === undefined ? {} : { start: start + say.later }) }));
  });
}).listen(socket, () => console.log("up"));`;

describe("whoever says to be the agent", { skip: withoutPostgres }, () => {
  test("has to have all of it: the place, the user, the title, the number, the start, the command and the number of the question", async (t) => {
    // A machine without any agent. Its own command is not the one that is looked for.
    const id = machine(t, { command: ["node", "-e", "setInterval(() => {}, 1000)"] });
    const { command } = questionFor(heldFor());
    const [HOME, CONTROL] = ["/var/lib/rewind", "/var/lib/rewind/control"];
    const SOCKET = `${CONTROL}/agent.sock`;
    const usual = { user: "rewind", title: "rewind-agent" as string | null, say: {} as object, home: "root:root 0711", control: "rewind:rewind 0700", other: null as string | null };
    /** Runs until it is told to end, with its first words. Without a title of its own it is called so by whoever started it, and has its words beside it. */
    async function impostor(user: string, title: string | null, given: object): Promise<string> {
      const words = ["-e", IMPOSTOR, JSON.stringify({ title, ...given })];
      const command = title === null ? ["node", "-e", 'require("node:child_process").spawn("node", process.argv.slice(1), { argv0: "rewind-agent", stdio: "inherit" })', "--", ...words] : ["node", ...words];
      const child = spawn("docker", ["exec", "--interactive", ...(user === "root" ? ["--privileged"] : []), "--user", user, id, ...command], { stdio: ["ignore", "pipe", "inherit"] });
      return await new Promise((resolve, reject) => (child.stdout.once("data", (said) => resolve(String(said).trim())), child.once("close", () => reject(new Error("the impostor ended")))));
    }
    async function tried(changed: Partial<typeof usual>): Promise<Process | null> {
      const { user, title, say, home, control, other } = { ...usual, ...changed };
      const set = (path: string, given: string) => { const [owner, mode] = given.split(" "); return `chmod ${mode} ${path} && chown ${owner} ${path}`; };
      // The rights here are few, so what is made belongs to root until the end.
      docker("exec", "--privileged", id, "sh", "-c", `rm -rf ${HOME} && mkdir -p ${CONTROL} && ${set(CONTROL, control)} && ${set(HOME, home)}`);
      try {
        const pid = other === null ? null : await impostor(other, "rewind-agent", { socket: null, say: {} });
        await impostor(user, title, { socket: SOCKET, other: pid, say: { command, ...say } });
        return await look(id);
      } finally {
        docker("exec", "--privileged", id, "sh", "-c", `for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null | grep -q '^rewind-agent' && kill -9 \${p#/proc/}; done; true`);
      }
    }
    // With nothing wrong it is believed. So each of the others is refused for the one thing that it has wrong.
    assert.notEqual(await tried({}), null);
    for (const [what, wrong] of [
      ["the number of another question", { say: { nonce: randomUUID() } }],
      ["another command", { say: { command: "0".repeat(64) } }],
      ["the process number of another", { say: { pid: 1 } }],
      ["another start", { say: { later: 1 } }],
      ["another title", { title: "rewind-agent2" }],
      ["more after its title", { title: "rewind-agent x" }],
      ["a program that is called so, with words of its own", { title: null }],
      ["the number and the start of a process of the application, which has taken the title", { title: "rewind-agent2", other: "rewind-app" }],
      ["more found than it says", { say: { found: { count: 1, some: [] } } }],
      ["nothing about its name", { say: { named: null } }],
      ["the application's user", { user: "rewind-app", control: "rewind-app:rewind-app 0700" }],
      ["the application's user, in a place that is open to all", { user: "rewind-app", control: "rewind:rewind 0777" }],
      ["root", { user: "root" }],
      ["a place that others can enter", { control: "rewind:rewind 0755" }],
      ["a place in a directory that is not root's", { home: "rewind-app:rewind-app 0711" }],
      ["a place in a directory that anybody can change", { home: "root:root 0777" }],
    ] as [string, Partial<typeof usual>][]) await refuses(tried(wrong), NOT_FOUND, what);
    await refuses(tried({ say: { found: { count: 1, some: [{ name: "REGION", known: false }] } } }), /started with 1 variable that neither.*: REGION\. No value/);
    await refuses(tried({ say: { found: { count: 1, some: [{ name: `${CANARY} x`, known: false }] } } }), /1 variable that neither.*: one whose name is not shown\. No value/);
    await refuses(tried({ say: { named: false } }), /not started with the one name/);
  });

  test("is not believed against the kernel, where that shows root what it was started with", async (t) => {
    const id = machine(t, { rights: ALL, command: ["node", "-e", "setInterval(() => {}, 1000)"] });
    docker("exec", id, "sh", "-c", "mkdir -p /var/lib/rewind/control && chown rewind:rewind /var/lib/rewind/control && chmod 0700 /var/lib/rewind/control && chmod 0711 /var/lib/rewind");
    const { command } = questionFor(heldFor());
    // It says that there is nothing, and there is.
    docker("exec", "--detach", "--env", `REGION=${CANARY}`, "--user", "rewind", id, "node", "-e", IMPOSTOR, JSON.stringify({ title: "rewind-agent", socket: "/var/lib/rewind/control/agent.sock", say: { command } }));
    while (docker("exec", id, "sh", "-c", "ls /var/lib/rewind/control") === "") await sleep(50);
    await refuses(look(id), /started with \d variables? that neither.*: (?:.*, )?REGION/);
  });

  test("cannot have its very command either: before it has its title it is root's, and there is one of it", async (t) => {
    const id = machine(t, { rights: ALL, command: ["node", "-e", "setInterval(() => {}, 1000)"] });
    // Node waits in here for good, before it gets to the command that it was given.
    const waiting = ["--env", "NODE_OPTIONS=--import=data:text/javascript,setInterval(()=>{},1000);await%20new%20Promise(()=>{})"];
    const start = (user: string) => docker("exec", "--detach", ...waiting, "--user", user, id, ...COMMAND);
    const running = async (count: number) => { while (Number(docker("exec", id, "sh", "-c", "grep -l startedWith /proc/[0-9]*/cmdline 2>/dev/null | wc -l")) < count) await sleep(50); };
    start("rewind-app");
    await running(1);
    await refuses(look(id), NOT_FOUND);
    docker("restart", "--timeout", "0", id);
    start("root");
    await running(1);
    await refuses(look(id), /started with 1 variable that neither.*: NODE_OPTIONS\. No value/);
    start("root");
    await running(2);
    await refuses(look(id), NOT_FOUND);
  });
});
