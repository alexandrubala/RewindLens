// SYNTHETIC. Which process of a machine is the PostgreSQL server, so that a try to signal it is one on the server and on nothing else.
//
// A list of processes is old as soon as it is there: any of them can end before it is looked at. Node sorts the list as text, so a
// process 107 that has just begun, and is about to end, comes before a server that has been process 21 all along.
import { readdirSync, readFileSync } from "node:fs";

/** What the kernel says of a process that is no more: before its file is opened, and after that. */
const GONE = ["ENOENT", "ESRCH"];

/** What goes wrong in looking for the server has no code, or the caller would take it for the answer to the signal. */
function looking(what, work) {
  try {
    return work();
  } catch (error) {
    throw new Error(`${what} cannot be looked at: ${error.code ?? error.message}`, { cause: error });
  }
}

/** A process by its number, or null for one that has ended. All of it is from one read, and so of one process. */
function processOf(pid, read) {
  const stat = looking(`process ${pid}`, () => {
    try {
      return read(pid);
    } catch (error) {
      if (GONE.includes(error.code)) return null;
      throw error;
    }
  });
  if (stat === null) return null;
  // The name is in brackets, and may have brackets in it. See proc_pid_stat(5) for what follows it.
  const [, name, rest] = /^\d+ \((.*)\) (.*)$/s.exec(stat) ?? [];
  if (rest === undefined) throw new Error(`process ${pid} cannot be looked at: this is no stat of a process`);
  const [state, parent, ...others] = rest.trim().split(" ");
  // Ended, and only its number is left until its parent has asked about it.
  if (state === "Z" || state === "X") return null;
  return { pid, name, parent: Number(parent), began: others[17] };
}

/** The one that the others called `postgres` come from. They come and go, and it stays. */
function theServer(list, read) {
  const all = looking("the list of processes", list).map((pid) => processOf(pid, read)).filter((each) => each?.name === "postgres");
  const servers = all.filter(({ parent }) => !all.some(({ pid }) => pid === parent));
  if (servers.length !== 1) throw new Error(`${servers.length} PostgreSQL servers are running, and not one`);
  return servers[0];
}

/** Throws what the kernel answers, and only where that was an answer about the server. */
export function signalTheServer({
  list = () => readdirSync("/proc").filter((each) => /^\d+$/.test(each)).map(Number),
  read = (pid) => readFileSync(`/proc/${pid}/stat`, "utf8"),
  signal = (pid) => process.kill(pid, 0),
} = {}) {
  const server = theServer(list, read);
  try {
    return signal(server.pid);
  } catch (refusal) {
    // A number is given again, so the same number is not enough.
    if (processOf(server.pid, read)?.began !== server.began) throw new Error(`the server ended while it was signalled, which was answered with ${refusal.code}`, { cause: refusal });
    throw refusal;
  }
}
