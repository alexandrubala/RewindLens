import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { problemOf, type ExecResult } from "../provider.ts";
import { nameShown, type Asked } from "./as-asked.ts";

const LOOK = readFileSync(join(import.meta.dirname, "../../../fixtures/environment/look.mjs"), "utf8");
/** Its first word is the program of the image. That image is one that was looked at, or nothing it says would count. */
export const LOOK_COMMAND: readonly string[] = ["node", "--input-type=module", "-e", LOOK];
/** For the machine's own command to be there. A machine runs before its command does. */
const READY_MS = 5000;
/** For the agent of the machines for PostgreSQL to answer, where it had its title already when it was looked for first: the longest that a server and an application may take to start, and a little. */
const AGENT_READY_MS = 45_000;
/** For all the rest of a look. */
const REST_MS = 15_000;
/** The one program here that takes a title in place of its command, and root's rights from itself. So it is asked for its variables, and nothing else ever is. */
const AGENT: readonly string[] = ["node", "--input-type=module", "-e", readFileSync(join(import.meta.dirname, "../../../fixtures/http-postgres/agent.mjs"), "utf8")];

export interface Question {
  readonly nonce: string;
  readonly env: Readonly<Record<string, string>>;
  readonly command: string;
  readonly program: string;
  readonly readyMs: number;
  readonly host: string;
  readonly startedAs: string;
  readonly agent: boolean;
}

/** One process, by the kernel's word: its number, and when it started. A fork of the machine goes on with the very same. */
export interface Process {
  readonly pid: number;
  readonly start: number;
}

/**
 * How a machine is called, by the run that made it and by nobody else: the vendor's kernel takes the name of the machine for its own.
 * `startedAs` is that of the machine in which its command was started. For one that was booted it is the same. A fork goes on with
 * the memory of its source, and has the source's name there, while its kernel has the fork's. Read so on Virtax on 27 December 2026.
 */
export interface Names {
  readonly host: string;
  readonly startedAs: string;
}

/** What a run itself keeps of one of its machines. */
export interface Held {
  readonly asked: Asked;
  readonly names: Names;
  /** The agent in it, from the first look on, or in the machine that it is a fork of. Any later look has to find that one. */
  readonly process?: Process;
}

interface Seen {
  readonly name: string;
  readonly known: boolean;
}

export function questionFor({ asked: { command: [program = "", ...args], env }, names: { host, startedAs }, process }: Held, nonce: string = randomUUID()): Question {
  const agent = AGENT.every((word, index) => word === [program, ...args][index]);
  const hash = createHash("sha256");
  for (const word of args) hash.update(word).update("\0");
  return { nonce, env, command: hash.digest("hex"), program: program.split("/").at(-1)!, readyMs: agent && process === undefined ? AGENT_READY_MS : READY_MS, host, startedAs, agent };
}

/**
 * Rejects unless the machine itself says that neither its own command nor one that is run in it now has a variable that the image
 * does not give it, and that it is called what the run has called it. An answer that is not whole is none, and without one nothing
 * is taken for granted.
 *
 * This is one moment, and of the two alone. Whatever was put in and taken out again in between is not seen, and neither is a file
 * that a secret was put into, nor what other processes hold. It says so much for the memory of the machine, and no more.
 *
 * Resolves with the agent's process where that is the machine's command, and with null for any other command.
 */
export async function assertClean(name: string, held: Held, exec: (command: readonly string[], options: { readonly input: string; readonly timeoutMs: number }) => Promise<ExecResult>): Promise<Process | null> {
  const question = questionFor(held);
  const refuse = (why: string): never => {
    throw new Error(`machine ${name} is not used: ${why}. No value is shown`);
  };
  const timeoutMs = question.readyMs + REST_MS;
  const ran = await exec(LOOK_COMMAND, { input: JSON.stringify(question), timeoutMs });
  // What it printed is not repeated either: it can be anything where the program was not this one.
  const problem = problemOf(ran, timeoutMs);
  if (problem !== null) refuse(`it did not say which variables are in it: the look ${problem}`);
  const { host, named, here, command, which } = answerIn(ran.stdout, question) ?? refuse("it did not say which variables are in it: the answer is not whole");
  if (command === null) refuse(`its own command was not found in it within ${question.readyMs} ms, so nobody can say what that was started with`);
  if (!host) refuse("its kernel has another name than this run gave the machine");
  const said = [["a command in it sees", here], ["its own command was started with", command!]].flatMap(([who, found]) => {
    const { count, some } = found as Found;
    if (count === 0) return [];
    const names = some.map(({ name, known }) => `${nameShown(name) ?? "one whose name is not shown"}${known ? " with another value than it should have" : ""}`);
    return [`${who as string} ${count} variable${count === 1 ? "" : "s"} that neither its image nor this program gave it: ${names.join(", ")}${count > some.length ? " and others" : ""}`];
  });
  if (said.length > 0) refuse(said.join("; "));
  if (!named) refuse("its own command was not started with the one name that a machine gives it, so nobody can say in which one it was started");
  if (held.process !== undefined && (which?.pid !== held.process.pid || which.start !== held.process.start)) refuse("its own command is another process than the one that was looked at when it was started");
  return which;
}

const isProcess = (value: unknown): value is Process => {
  const { pid, start } = (value ?? {}) as Partial<Process>;
  return Number.isSafeInteger(pid) && pid! > 0 && Number.isSafeInteger(start) && start! >= 0;
};

interface Found {
  readonly count: number;
  readonly some: readonly Seen[];
}

function answerIn(stdout: string, { nonce, agent }: Question): { readonly host: boolean; readonly named: boolean; readonly here: Found; readonly command: Found | null; readonly which: Process | null } | null {
  const prefix = `REWIND-ENVIRONMENT ${nonce} `;
  const lines = stdout.split("\n").filter((line) => line.startsWith(prefix));
  if (lines.length !== 1) return null;
  const isFound = (value: unknown): value is Found => {
    const { count, some } = (value ?? {}) as Partial<Found>;
    return Number.isSafeInteger(count) && Array.isArray(some) && some.length <= count! && (some.length > 0) === (count! > 0) && some.every((each: Partial<Seen> | null) => typeof each?.name === "string" && typeof each.known === "boolean");
  };
  try {
    const { host, named, here, command, which } = JSON.parse(lines[0]!.slice(prefix.length)) as Readonly<Record<"host" | "named" | "here" | "command" | "which", unknown>>;
    if (typeof host !== "boolean" || typeof named !== "boolean" || !isFound(here) || !(command === null || isFound(command))) return null;
    // Which process it is has to be said of the agent that was found, and is said of nothing else.
    if (!(agent && command !== null)) return which === null ? { host, named, here, command, which } : null;
    return isProcess(which) ? { host, named, here, command, which } : null;
  } catch {
    return null;
  }
}
