// Runs inside a machine through `exec`, and says which variables a command there sees that it should not, and which ones the
// machine's own command was started with. It never says a value. The question comes on standard input:
//   nonce    repeated in the answer
//   env      the variables that the image gives, with their values
//   command  the SHA-256 of the arguments of the machine's own command, each followed by a zero byte, its program left out
//   program  the last part of that program's path
//   readyMs  how long to wait for that command to be there
//   host     what the run has called this machine, and so what its kernel has to call it
//   startedAs  what it has called the machine in which that command was started: this one, or the one that this is a fork of
// The cluster tells of a machine's variables, but not of those that it takes from a whole store of secrets. A command sees those too.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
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

/** Names alone. One of another form than programs use could hold anything, and is only counted among them. */
const shown = (name) => (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) ? name : "");
function foreign(variables, place) {
  const given = GIVEN[place];
  const found = [];
  for (const [name, value] of variables) {
    if (Object.hasOwn(question.env, name) ? question.env[name] === value : Object.hasOwn(given, name) ? given[name] === value : name === "HOSTNAME" ? value === (place === "here" ? hostname() : question.startedAs) : Object.hasOwn(USUAL, name) && USUAL[name].test(value)) continue;
    found.push({ name: shown(name), known: Object.hasOwn(question.env, name) || Object.hasOwn(given, name) || name === "HOSTNAME" || Object.hasOwn(USUAL, name) });
  }
  return found.sort((one, other) => (one.name < other.name ? -1 : 1));
}

/** As the kernel keeps them, from when the program was started. */
function variablesOf(pid) {
  const pairs = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter((pair) => pair !== "");
  return pairs.map((pair) => (pair.includes("=") ? [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)] : [pair, ""]));
}

/** The processes that run the machine's own command. The program can stand there with its path or without. */
function own() {
  return readdirSync("/proc").filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid).filter((pid) => {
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

let command = null;
let named = false;
for (const until = performance.now() + question.readyMs; command === null; ) {
  try {
    const all = own();
    if (all.length > 0) {
      const each = all.map(variablesOf);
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
process.stdout.write(`\nREWIND-ENVIRONMENT ${question.nonce} ${JSON.stringify({ host: hostname() === question.host, named, here: few(here), command: few(command) })}\n`);
