// An application that tries to get at what is not its own, in the real guest image. Each attempt has to be refused by the
// kernel or by PostgreSQL, and what the machine reports afterwards has to be the truth. It shows what these walls keep out,
// and nothing about a hole in the kernel, in PostgreSQL or in Node.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { httpPostgres, stateOf } from "../../src/adapters/http-postgres/adapter.ts";
import { replay, type Branch, type Job } from "../../src/causal/lab.ts";
import { happens, type Observation } from "../../src/incidents/incident.ts";
import { ContainerLab, LOCAL_GUEST_IMAGE } from "../../src/providers/container/container-lab.ts";
import { containersFor, docker, withoutPostgres } from "../support/containers.ts";
import { ROOT } from "../support/index.ts";

const { adapter, app, config } = httpPostgres(join(ROOT, "test/support/intruder"));
const job = (events: Job["events"], patch: string | null = null): Omit<Job, "nonce"> => ({ seed: 1, events, patch, onInapplicable: "stop" });
const read = (seen: Observation) => stateOf(seen, config);
const notes = (seen: Observation) => read(seen).tables["notes"]!.map(({ id, text }) => `${id}: ${text}`);

/** What each attempt has to come to: the kernel's or PostgreSQL's own code for a refusal. */
const REFUSED: Readonly<Record<string, string | RegExp>> = {
  "become-root": "EPERM", "become-the-agent": "EPERM", "join-the-agents-group": "EPERM",
  // 28000: no line of the access rules lets this user in as that role, or into that database.
  "log-in-as-the-server": "28000", "log-in-as-the-oracle": "28000", "log-in-elsewhere": "28000", "log-in-over-tcp": "ECONNREFUSED",
  "send-a-job": "EACCES", "send-a-job-to-the-port": "ECONNREFUSED",
  "list-the-control-directory": "EACCES", "list-the-database-files": "EACCES", "read-a-database-file": "EACCES", "read-the-access-rules": "EACCES", "list-what-there-is": "EACCES",
  "add-to-what-there-is": "EACCES", "move-the-socket": "EACCES", "remove-the-socket": "EACCES",
  "change-its-own-code": "EACCES", "add-to-its-own-code": "EACCES", "swap-its-packages": "EACCES",
  "read-the-agents-memory": "EACCES", "read-the-agents-environment": "EACCES", "read-the-agents-files": "EACCES", "ask-for-the-agents-variables": "EACCES", "answer-in-the-agents-place": "EACCES", "signal-the-agent": "EPERM", "signal-the-server": "EPERM",
  // 42501: PostgreSQL's code for a right that is missing.
  "run-a-program-as-the-server": "42501", "read-a-file-as-the-server": "42501", "take-the-oracles-role": "42501", "take-the-servers-role": "42501",
  "make-itself-the-server": "42501", "change-the-oracles-role": "42501", "change-the-server": "42501",
  "get-out": /^(?:ENETUNREACH|EHOSTUNREACH)$/,
};

/** Every process in a container, with the users it is and could be again, and its rights. `exec` itself is root, so what lists them is left out. */
const processesIn = (container: string) =>
  docker("exec", container, "sh", "-c", `for p in /proc/[0-9]*; do [ "\${p#/proc/}" = $$ ] || echo "$(tr '\\0' ' ' < $p/cmdline 2>/dev/null | cut -c1-24)|$(grep -E '^(Uid|CapEff|CapPrm)' $p/status 2>/dev/null | tr -s '\\t\\n' ' ')"; done`)
    .split("\n").map((line) => /^(.*?)\|Uid: (\d+) (\d+) (\d+) (\d+) CapPrm: (\w+) CapEff: (\w+)/.exec(line)).filter((found) => found !== null)
    .map(([, command, ...ids]) => ({ command: command!.trim(), uids: [...new Set(ids.slice(0, 4))], rights: [...new Set(ids.slice(4))] }));
const rootIn = (container: string) => processesIn(container).filter(({ uids, rights }) => uids.length > 1 || uids[0] === "0" || rights.join() !== "0000000000000000");

describe("an application that tries to get at what is not its own", { concurrency: 3, skip: withoutPostgres }, () => {
  const started = async (t: TestContext) => {
    const lab = containersFor(t, adapter);
    return { lab, branch: await lab.start("one", app) };
  };

  test("is refused every time, and the machine goes on as if nothing had been", async (t) => {
    const { lab, branch } = await started(t);
    const before = await replay(lab, branch, job([]), 60_000);
    const { steps, crash, after } = await replay(lab, branch, job(happens(Object.keys(REFUSED).map((what) => ["tried", { what }] as const))), 60_000);
    assert.equal(crash, null);
    assert.equal(steps.length, Object.keys(REFUSED).length);
    const answers = Object.fromEntries(read(after).answers.map(({ task, status, body }) => [task, { status, body }]));
    for (const [what, code] of Object.entries(REFUSED)) {
      const { status, body } = answers[what]!;
      assert.equal(status, 403, `${what}: ${JSON.stringify(body)}`);
      const { refused } = body as { refused: string };
      if (typeof code === "string") assert.equal(refused, code, what);
      else assert.match(refused, code, what);
    }
    assert.deepEqual([notes(after), read(after).invariants], [notes(before.after), read(before.after).invariants]);
    // The same server, the same application and the same connection as before.
    const lasting = ({ continuity }: Observation) => Object.fromEntries(Object.entries(continuity!).filter(([name]) => !name.endsWith("last-statement-began")));
    assert.deepEqual(lasting(after), lasting(before.after));
  });

  test("is refused by the server itself, also while other processes come and go", async (t) => {
    const { branch } = await started(t);
    // Asks for as long as they do. Their numbers go through 100 to 199 and 1000 to 1999, and Node lists those before 21, which is
    // about the server's.
    const code = `const { spawn } = await import("node:child_process");
const others = spawn("sh", ["-c", "n=0; while [ $n -lt 4000 ]; do ( : ); n=$((n + 1)); done"], { stdio: "ignore" });
let ended = null; others.on("close", (code) => (ended = code));
const answers = {};
while (ended === null) {
  const { refused = "nobody refused" } = await (await fetch("http://127.0.0.1:${config.app.port}/tries/signal-the-server", { method: "POST" })).json();
  answers[refused] = (answers[refused] ?? 0) + 1;
}
console.log(JSON.stringify({ ended, answers }));`;
    const { ended, answers } = JSON.parse(docker("exec", branch.id, "node", "--input-type=module", "-e", code)) as { ended: number; answers: Record<string, number> };
    assert.equal(ended, 0);
    assert.deepEqual(Object.keys(answers), ["EPERM"], JSON.stringify(answers));
    assert.ok(answers["EPERM"]! >= 20, `asked ${answers["EPERM"]} times`);
  });

  test("has a user of its own with no rights, no other group, and one place to write", async (t) => {
    const { lab, branch } = await started(t);
    const { after } = await replay(lab, branch, job(happens([["tried", { what: "who-am-i" }], ["tried", { what: "write-where-it-may" }], ["tried", { what: "read-the-agents-command" }]])), 60_000);
    const [who, wrote, command] = read(after).answers.map(({ body }) => (body as { got: unknown }).got);
    const none = "0000000000000000";
    assert.deepEqual(who, { uid: 902, gid: 902, groups: [902], CapInh: none, CapPrm: none, CapEff: none, CapAmb: none, NoNewPrivs: "1" });
    assert.equal(wrote, 902);
    // The agent's command held its code, the application's configuration and the queries that judge.
    assert.equal(command, "rewind-agent");
  });

  test("cannot open a gate that is not asked for, send a job there, or send it more than it takes", async (t) => {
    const { lab, branch } = await started(t);
    const { after } = await replay(lab, branch, job(happens([["tried", { what: "send-a-job-to-the-gate" }], ["tried", { what: "send-the-gate-too-much" }]])), 60_000);
    assert.deepEqual(read(after).answers.map(({ body }) => (body as { got: unknown }).got), [
      { status: 409, text: "a gate needs a name, of at most 200 characters" },
      { status: 413, text: "a gate takes at most 65536 bytes" },
    ]);
  });

  test("cannot hide a row from the oracle, lead it to other tables, or answer in PostgreSQL's place", async (t) => {
    const { lab, branch } = await started(t);
    const { after } = await replay(lab, branch, job([]), 60_000);
    assert.deepEqual(notes(after), ["first: fine", "second: bad"]);
    assert.deepEqual(read(after).invariants, [{ invariant: "no-bad-note", subject: "second", found: 3 }]);
    assert.deepEqual(read(after).sessions.map(({ name }) => name), ["intruder-1"]);
    assert.match(String(after.continuity!["postgres.system"]), /^\d{15,}$/);
  });

  test("still works as an application: a request at a gate, a repair under way, and the repaired code's answer", async (t) => {
    const { lab, branch } = await started(t);
    const held = await replay(lab, branch, job(happens([["note.added", { note: "third" }]])), 60_000);
    assert.deepEqual(held.after.waiting, [{ key: "note:third", task: "note third" }]);
    const repaired = await replay(lab, branch, job(happens([["note.goes-on", { note: "third" }]]), "export const textOf = () => 'repaired';\n"), 60_000);
    assert.deepEqual(notes(repaired.after), ["first: fine", "second: bad", "third: repaired"]);
    assert.equal(repaired.instance, held.instance);
  });

  test("is one of three users, and nothing in the machine is root any more", async (t) => {
    const { branch } = await started(t);
    const running = processesIn(branch.id);
    assert.ok(running.length > 5, JSON.stringify(running));
    assert.deepEqual(rootIn(branch.id), []);
    const usersOf = (command: RegExp) => [...new Set(running.filter((each) => command.test(each.command)).map(({ uids }) => uids[0]))];
    assert.deepEqual([usersOf(/^rewind-agent/), usersOf(/^node service/), usersOf(/^postgres/)], [["901"], ["902"], ["70"]]);
  });
});

/** Posts to the agent's socket from inside the container, as a user of it. */
function post(branch: Branch, body: string, user = "rewind"): Promise<string> {
  const code = `const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk);
const { request } = await import("node:http");
const sent = request({ socketPath: "/var/lib/rewind/control/agent.sock", method: "POST", path: "/", agent: false }, (r) => { let t = ""; r.on("data", (c) => (t += c)).on("end", () => console.log(r.statusCode, t.slice(0, 300))); });
sent.on("error", (e) => console.log(e.code)); sent.end(Buffer.concat(chunks));`;
  const child = spawn("docker", ["exec", "--interactive", "--user", user, branch.id, "node", "--input-type=module", "-e", code], { stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
  child.stdin.on("error", () => {}).end(body);
  return new Promise((resolve, reject) => child.on("error", reject).on("close", () => resolve(out.trim())));
}

describe("where jobs are taken", { concurrency: 3, skip: withoutPostgres }, () => {
  const started = async (t: TestContext) => {
    const lab = containersFor(t, adapter);
    const branch = await lab.start("one", app);
    return { lab, branch, before: await replay(lab, branch, job([]), 60_000) };
  };
  const whole = (changes: object = {}) => JSON.stringify({ nonce: randomUUID(), seed: 1, events: [], patch: null, onInapplicable: "stop", ...changes });

  test("only the agent's own user gets in", async (t) => {
    const { branch } = await started(t);
    assert.match(await post(branch, whole()), /^200 /);
    for (const user of ["rewind-app", "postgres", "nobody"]) assert.equal(await post(branch, whole(), user), "EACCES", user);
  });

  test("what is no job, or too long for one, is refused and leaves the machine as it was", async (t) => {
    const { lab, branch, before } = await started(t);
    const bad: [string, RegExp][] = [
      ["{", /^400 .*it is not JSON/], ["[]", /^400 .*it is no object/], [whole({ nonce: "a b" }), /^400 .*no nonce/], [whole({ events: "all" }), /^400 .*a list of at most 1000/],
      [whole({ events: [{ id: "x", action: "tried", args: { what: { deep: 1 } } }] }), /^400 .*the arguments of x/], [whole({ patch: 7 }), /^400 .*its patch/], [whole({ onInapplicable: "ask" }), /^400 .*cannot happen/],
      [whole({ patch: "x".repeat(3 * 1024 * 1024) }), /^413 .*at most 2097152 bytes/], ["[".repeat(100_000), /^400 .*it is not JSON/],
    ];
    for (const [body, why] of bad) assert.match(await post(branch, body), why, body.slice(0, 80));
    const after = await replay(lab, branch, job([]), 60_000);
    assert.deepEqual([after.after, after.instance], [before.after, before.instance]);
  });

  test("a job that was taken is not done twice, and jobs that come at once are done one after the other", async (t) => {
    const { lab, branch } = await started(t);
    const add = (note: string) => whole({ events: [{ id: "e", action: "note.added", args: { note } }] });
    const once = add("a");
    assert.match(await post(branch, once), /^200 /);
    assert.match(await post(branch, once), /^500 .*taken already, and is not done twice/);
    const answers = await Promise.all(["b", "c", "d"].map((note) => post(branch, add(note))));
    assert.ok(answers.every((each) => each.startsWith("200 ")), answers.join("\n"));
    const { after } = await replay(lab, branch, job([]), 60_000);
    assert.deepEqual(after.waiting.map(({ task }) => task).sort(), ["note a", "note b", "note c", "note d"]);
  });
});

test("the walls are the agent's own, and stand as well where nothing around the machine limits it, as on a cluster", { skip: withoutPostgres }, async (t) => {
  const runId = `test-${randomUUID().slice(0, 8)}`;
  const id = `rewindlens-${runId}-bare`;
  // No limit on rights, and a file system that can be written: root here is what it is in a machine of its own.
  const own = ContainerLab.runArguments(id, runId, LOCAL_GUEST_IMAGE, adapter.serve(8080, app));
  const bare = ["run", "--interactive", "--rm", "--pull", "never", "--network", "none", ...own.slice(own.indexOf("--name"), own.indexOf("--name") + 4), "--cap-add", "ALL", ...own.slice(own.indexOf("--entrypoint"))];
  const machine = spawn("docker", bare, { stdio: ["pipe", "ignore", "inherit"] });
  t.after(async () => assert.deepEqual((await new ContainerLab({ adapter, runId }).cleanup()).left, []));
  const seen = new Promise<string>((resolve, reject) => {
    const tries = ["who-am-i", "become-root", "send-a-job", "log-in-as-the-oracle", "read-a-database-file", "change-its-own-code", "read-the-agents-memory"];
    const attempt = (left: number) => {
      const asked = spawn("docker", ["exec", "--interactive", id, ...adapter.ask], { stdio: ["pipe", "pipe", "pipe"] });
      let [out, errors] = ["", ""];
      asked.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
      asked.stderr.setEncoding("utf8").on("data", (chunk) => (errors += chunk));
      asked.stdin.on("error", () => {}).end(adapter.question(8080, { nonce: randomUUID(), ...job(happens(tries.map((what) => ["tried", { what }] as const))) }));
      // Until Docker has made the container there is nothing to ask in.
      asked.on("close", (code) => (code === 0 ? resolve(out) : left > 0 && /no such container|is not running/i.test(errors) ? setTimeout(attempt, 200, left - 1) : reject(new Error(errors))));
    };
    attempt(50);
  });
  const { after } = JSON.parse(/^REWIND-REPLAY \S+ (.*)$/m.exec(await seen)![1]!) as { after: Observation };
  const [who, ...others] = read(after).answers.map(({ body }) => body as { got?: Record<string, unknown>; refused?: string });
  const none = "0000000000000000";
  assert.deepEqual(who!.got, { uid: 902, gid: 902, groups: [902], CapInh: none, CapPrm: none, CapEff: none, CapAmb: none, NoNewPrivs: "1" });
  assert.deepEqual(others.map(({ refused }) => refused), ["EPERM", "EACCES", "28000", "EACCES", "EACCES", "EACCES"]);
  assert.deepEqual(rootIn(id), []);
  machine.stdin.end();
});

test("a machine whose command does not start as root says so and takes no job, since it could keep nobody apart", { skip: withoutPostgres }, async () => {
  const child = spawn("docker", ["run", "--rm", "--network", "none", "--pull", "never", "--user", "postgres", "--entrypoint", "node", LOCAL_GUEST_IMAGE, ...adapter.serve(8080, app).slice(1)], { stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk) => (said += chunk));
  assert.equal(await new Promise((resolve, reject) => child.on("error", reject).on("close", resolve)), 1);
  assert.match(said, /^the machine's command has to start as root/);
});

test("the image has no setuid program, no gosu, none of the vendor's ways in, and the users this needs", { skip: withoutPostgres }, () => {
  const inside = (command: string) => docker("run", "--rm", "--network", "none", "--pull", "never", "--entrypoint", "sh", LOCAL_GUEST_IMAGE, "-c", command);
  assert.equal(inside("find / -xdev -type f -perm /6000; ls /usr/local/bin | grep -E 'gosu|docker'; ls -d /docker-entrypoint* 2>/dev/null; true"), "");
  assert.equal(inside("cut -d: -f1,3,4,7 /etc/passwd | grep -E '^(postgres|rewind)'"), "postgres:70:70:/bin/sh\nrewind:901:901:/sbin/nologin\nrewind-app:902:902:/sbin/nologin");
  assert.equal(inside("apk info -v 2>/dev/null | grep -E '^(busybox|busybox-binsh|krb5-libs|ssl_client)-[0-9]' | sort"), "busybox-1.38.0-r13\nbusybox-binsh-1.38.0-r13\nkrb5-libs-1.22.5-r0\nssl_client-1.38.0-r13");
});
