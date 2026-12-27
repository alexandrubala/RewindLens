// Runs inside a machine through `exec`, and says which variables a command there sees that it should not, and which ones the
// machine's own command was started with. It never says a value. The question comes on standard input:
//   nonce    repeated in the answer
//   env      the variables that the image gives, with their values
//   command  the SHA-256 of the arguments of the machine's own command, each followed by a zero byte, its program left out
//   program  the last part of that program's path
//   readyMs  how long to wait for that command to be there
//   host     what the run has called this machine, and so what its kernel has to call it
//   startedAs  what it has called the machine in which that command was started: this one, or the one that this is a fork of
//   agent    whether that command is the agent of the machines for PostgreSQL, word for word. It alone hides its command, so it is asked itself
// The cluster tells of a machine's variables, but not of those that it takes from a whole store of secrets. A command sees those too.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

const question = JSON.parse(readFileSync(0, "utf8"));
const MOST = 20;

/** What systems give a command by themselves. Each has so few values that nothing can be hidden in one. */
const USUAL = {
  HOME: /^\/(?:root)?$/,
  USER: /^root$/,
  LOGNAME: /^root$/,
  SHELL: /^\/bin\/(?:sh|ash|bash)$/,
  PWD: /^\/$/,
  OLDPWD: /^\/$/,
  SHLVL: /^\d$/,
  TERM: /^(?:linux|dumb|xterm|xterm-256color|vt100|vt220)$/,
  LANG: /^(?:C|POSIX|C\.UTF-8|en_US\.(?:utf8|UTF-8))$/,
  LC_ALL: /^(?:C|POSIX|C\.UTF-8|en_US\.(?:utf8|UTF-8))$/,
  TZ: /^UTC$/,
  _: /^\/(?:usr\/)?(?:local\/)?bin\/[a-z]{1,12}$/,
};

/**
 * What the vendor's machines give by themselves, each with the one value that was read in such a machine, and only where it was read:
 * `here` for a command that is run in it, `command` for its own command. A name alone lets nothing through, and neither does the
 * right value in the other place. Nothing stands here that was not measured: these on 27 December 2026, on Virtax, in a machine from
 * each of the two images that are known, with no data in it. None of them says anything of whose machine it is or what is in it.
 */
const GIVEN = { here: { SYSTEMD_IGNORE_CHROOT: "1", XDG_RUNTIME_DIR: "/run/user/0" }, command: { container: "docker" } };

/** The one value of each name that is known, in this place. What the image gives comes first. */
const exactIn = (place) => ({ HOSTNAME: place === "here" ? hostname() : question.startedAs, ...GIVEN[place], ...question.env });

/** Names alone. One of another form than programs use could hold anything, and is only counted among them. */
const shown = (name) => (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) ? name : "");
function foreign(variables, place) {
  const exact = exactIn(place);
  const found = [];
  for (const [name, value] of variables) {
    if (Object.hasOwn(exact, name) ? exact[name] === value : Object.hasOwn(USUAL, name) && USUAL[name].test(value)) continue;
    found.push({ name: shown(name), known: Object.hasOwn(exact, name) || Object.hasOwn(USUAL, name) });
  }
  return found.sort((one, other) => (one.name < other.name ? -1 : 1));
}

/** As the kernel keeps them, from when the program was started. */
function variablesOf(pid) {
  const pairs = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter((pair) => pair !== "");
  return pairs.map((pair) => (pair.includes("=") ? [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)] : [pair, ""]));
}

const others = () => readdirSync("/proc").filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid);

/** The processes that run the machine's own command. The program can stand there with its path or without. */
function own() {
  return others().filter((pid) => {
    let line;
    try {
      line = readFileSync(`/proc/${pid}/cmdline`);
    } catch {
      return false;
    }
    const end = line.indexOf(0);
    return end > 0 && line.subarray(0, end).toString("utf8").split("/").at(-1) === question.program && createHash("sha256").update(line.subarray(end + 1)).digest("hex") === question.command;
  });
}

/** A fork goes on with the memory of its source, and so with the name that its command was started with there. One process, one name. */
const isNamed = (variables) => variables.filter(([name]) => name === "HOSTNAME").length === 1;

/** The kernel's own word for when a process started. Another process with the same number has another one, and a fork of the machine the same. */
const startOf = (pid) => Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1).split(" ")[19]);
const isRunBy = (pid, uid) => /^Uid:\t(.+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1].split("\t").every((each) => Number(each) === uid);

/**
 * The agent of the machines for PostgreSQL hides its command from the application by a title, and gives up root for a user of its own.
 * From then on the kernel shows its variables only to somebody who has every right, and whether root has them in here is not known.
 * So the agent is asked, where it takes its jobs: nobody but its own user can get there. What it says of itself has to be what the
 * kernel says of one process, by its number, its start, its user and its title. A title alone finds nothing.
 */
const AGENT = { user: "rewind", title: "rewind-agent", home: "/var/lib/rewind", control: "/var/lib/rewind/control", socket: "/var/lib/rewind/control/agent.sock" };

/** As the agent's user for as long as this takes, and then as root again. Root need not have the right to go where only that user may. */
async function asTheAgent(work) {
  try {
    process.setegid(AGENT.user);
    process.seteuid(AGENT.user);
    return await work(process.geteuid());
  } finally {
    process.seteuid(0);
    process.setegid(0);
  }
}

const askTheAgent = () =>
  new Promise((resolve, reject) => {
    const sent = request({ socketPath: AGENT.socket, method: "POST", path: "/variables", agent: false, timeout: 3000 }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (chunk) => (text.length > 64 * 1024 ? sent.destroy(new Error("too much")) : (text += chunk)));
      response.on("error", reject);
      response.on("end", () => (response.statusCode === 200 ? resolve(text) : reject(new Error("refused"))));
    });
    sent.on("error", reject).on("timeout", () => sent.destroy(new Error("no answer")));
    sent.end(JSON.stringify({ nonce: question.nonce, exact: exactIn("command"), forms: Object.fromEntries(Object.entries(USUAL).map(([name, form]) => [name, form.source])) }));
  });

/** Throws unless all of it fits together. */
async function agentsWord() {
  const need = (holds) => {
    if (!holds) throw new Error("this is not the agent's word");
  };
  const { uid, said } = await asTheAgent(async (uid) => {
    // Nobody but root can put another directory in the place of this one, and nobody but its owner gets in: whoever gets an answer there is its owner.
    const [home, control] = [AGENT.home, AGENT.control].map((path) => lstatSync(path));
    need(uid !== 0 && home.isDirectory() && home.uid === 0 && (home.mode & 0o022) === 0 && control.isDirectory() && (control.mode & 0o077) === 0);
    return { uid, said: JSON.parse(await askTheAgent()) };
  });
  need(said.nonce === question.nonce && said.command === question.command && typeof said.named === "boolean");
  need(Number.isSafeInteger(said.found.count) && said.found.some.length === Math.min(said.found.count, MOST));
  const all = others().filter((pid) => {
    try {
      const line = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      // It knows its number as the innermost of its namespaces has it, which need not be the one that this command is in.
      const inside = /^NSpid:\t(.+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1].split("\t").at(-1) ?? pid;
      return line.replace(/\0+$/, "") === AGENT.title && isRunBy(pid, uid) && Number(inside) === said.pid && startOf(pid) === said.start;
    } catch {
      return false;
    }
  });
  need(all.length === 1);
  // Where the kernel does tell, its word has to be as good as the agent's.
  let told = null;
  try {
    told = variablesOf(all[0]);
  } catch (error) {
    if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
  }
  const more = told === null ? [] : foreign(told, "command");
  return {
    named: said.named && (told === null || isNamed(told)),
    found: more.length > said.found.count ? more : [...said.found.some.map(({ name, known }) => ({ name: shown(String(name)), known: known === true })), ...Array(said.found.count - said.found.some.length).fill({ name: "", known: false })],
    which: { pid: Number(all[0]), start: said.start },
  };
}

let command = null;
let named = false;
let which = null;
for (const until = performance.now() + question.readyMs; command === null; ) {
  try {
    const all = own();
    if (question.agent && all.length === 0) ({ named, found: command, which } = await agentsWord());
    // Before it has its title it is root's, and one. Whatever else has the same words is not the agent.
    else if (question.agent ? all.length === 1 && isRunBy(all[0], 0) : all.length > 0) {
      const each = all.map(variablesOf);
      which = question.agent ? { pid: Number(all[0]), start: startOf(all[0]) } : null;
      named = each.every(isNamed);
      command = foreign(each.flat(), "command");
    }
  } catch {
    // It ended while it was looked at, or this system does not tell. Asked again, and in the end there is no answer.
    command = null;
  }
  if (command === null && performance.now() > until) break;
  if (command === null) await sleep(50);
}
const here = foreign(Object.entries(process.env), "here");
const few = (all) => all && { count: all.length, some: all.slice(0, MOST) };
process.stdout.write(`\nREWIND-ENVIRONMENT ${question.nonce} ${JSON.stringify({ host: hostname() === question.host, named, here: few(here), command: few(command), which })}\n`);
