// What the look inside a machine finds in a real Linux: a container on this computer, from the image that PostgreSQL's machines have.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, test, type TestContext } from "node:test";
import { LOCAL_GUEST_IMAGE } from "../../src/providers/container/container-lab.ts";
import type { ExecResult } from "../../src/providers/provider.ts";
import type { Asked } from "../../src/providers/virtax/as-asked.ts";
import { assertClean, type Names } from "../../src/providers/virtax/inside.ts";
import { docker, withoutPostgres } from "../support/containers.ts";
import { lookWith, MEASURED, wrongFor } from "../support/given.ts";

const CANARY = "canary-value-that-must-not-show";
const COMMAND = ["node", "-e", "setInterval(() => {}, 1000); // żółć"];
const ENV = { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", LANG: "en_US.utf8" };
const SOURCE: Names = { host: "forklab-source", startedAs: "forklab-source" };
const ASKED: Asked = { command: COMMAND, env: ENV, workdir: "/", user: null, stopSignal: null };

function machine(t: TestContext, ...more: string[]): string {
  const id = docker("run", "--detach", "--rm", "--init", "--pull", "never", "--network", "none", "--hostname", SOURCE.host, ...more, LOCAL_GUEST_IMAGE, ...COMMAND);
  t.after(() => void docker("rm", "--force", id));
  return id;
}

/** One whose own command alone was started with these, as a machine's first process can do it: what is run in it later does not get them. */
function started(t: TestContext, env: Readonly<Record<string, string>>, host = SOURCE.host, ...without: string[]): string {
  const id = docker("run", "--detach", "--rm", "--init", "--pull", "never", "--network", "none", "--hostname", host, LOCAL_GUEST_IMAGE, "env", ...without, ...Object.entries(env).map(([name, value]) => `${name}=${value}`), ...COMMAND);
  t.after(() => void docker("rm", "--force", id));
  return id;
}

const look = async (id: string, asked: Asked = ASKED, ...more: string[]) => await lookBy(null, id, asked, ...more);
/** `program` in place of the one that is used, or null. */
const lookBy = async (program: readonly string[] | null, id: string, asked: Asked = ASKED, ...more: string[]) => await lookFor(SOURCE, program, id, asked, ...more);
/** As it is asked of a machine with these names. */
const lookFor = async (names: Names, program: readonly string[] | null, id: string, asked: Asked = ASKED, ...more: string[]) =>
  await assertClean("one", { asked, names }, async (command, { input }) => await new Promise<ExecResult>((resolve) => {
    const child = spawn("docker", ["exec", "--interactive", ...more, id, ...(program ?? command)], { stdio: ["pipe", "pipe", "pipe"] });
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr, timedOut: false, signal: null }));
    child.stdin.end(input);
  }));
const refuses = async (work: Promise<unknown>, why: RegExp) =>
  await assert.rejects(work, ({ message }: Error) => (assert.match(message, why), assert.ok(!message.includes(CANARY)), true));

describe("the look inside a machine, in a real Linux", { skip: withoutPostgres }, () => {
  test("finds nothing where there is nothing but what the image gives", async (t) => {
    await look(machine(t));
  });

  test("finds what the machine was started with, in its own command and in every other, by name and never by value", async (t) => {
    await refuses(look(machine(t, "--env", `REGION=${CANARY}`)), /a command in it sees 1 variable that neither its image nor this program gave it: REGION; its own command was started with 1 variable that neither.*: REGION/);
    await refuses(look(machine(t, "--env", `HOME=/${CANARY}`)), /HOME with another value than it should have/);
    await refuses(look(machine(t, "--env", `PATH=${ENV.PATH}:/${CANARY}`)), /PATH with another value than it should have/);
  });

  test("tells what only its own command has from what only another one sees", async (t) => {
    const id = machine(t);
    await refuses(look(id, ASKED, "--env", `REGION=${CANARY}`), /not used: a command in it sees 1 variable that neither its image nor this program gave it: REGION\. No value is shown/);
    // Here a command gets the value that the image is said to give, and the machine's own command was started with another one.
    const other = machine(t, "--env", `REGION=${CANARY}`);
    await refuses(look(other, { ...ASKED, env: { ...ENV, REGION: "x" } }, "--env", "REGION=x"), /not used: its own command was started with 1 variable that neither.*: REGION with another value than it should have\. No value is shown/);
  });

  test("the rule, with a table that is made up: each value in its one place, and nothing else", async (t) => {
    const program = lookWith({ here: { FOR_ANY: "a" }, command: { FOR_OWN: "b" } });
    const right = started(t, { FOR_OWN: "b" });
    await lookBy(program, right, ASKED, "--env", "FOR_ANY=a");
    await refuses(lookBy(program, right, ASKED, "--env", `FOR_ANY=a${CANARY}`), /not used: a command in it sees 1 variable that neither.*: FOR_ANY with another value than it should have\. No value/);
    await refuses(lookBy(program, right, ASKED, "--env", "FOR_OWN=b"), /not used: a command in it sees 1 variable that neither.*: FOR_OWN\. No value/);
    await refuses(lookBy(program, started(t, { FOR_OWN: `b${CANARY}` })), /not used: its own command was started with 1 variable that neither.*: FOR_OWN with another value than it should have\. No value/);
    await refuses(lookBy(program, started(t, { FOR_OWN: "b", FOR_ANY: "a" })), /not used: its own command was started with 1 variable that neither.*: FOR_ANY\. No value/);
  });

  test("what the vendor's machines give by themselves: the value that was read there, where it was read, and until then none", async (t) => {
    const valueOf = ({ value }: { value: string | null }) => value !== null;
    const envOf = (place: string) => Object.fromEntries(MEASURED.filter((each) => each.place === place && valueOf(each)).map(({ name, value }) => [name, value!]));
    const flags = (env: Record<string, string>) => Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]);
    const [here, command] = [envOf("here"), envOf("command")];
    // All of them at once, as in a machine there.
    const id = started(t, command);
    await look(id, ASKED, ...flags(here));
    for (const each of MEASURED) {
      const wrong = [...wrongFor(each).filter((value) => value !== "" && !/\n/.test(value)).slice(-4), ...(each.value === null ? [] : [each.value])];
      for (const value of wrong) {
        // The right one is tried in the other place, and a wrong one where it belongs.
        const place = value === each.value ? (each.place === "here" ? "command" : "here") : each.place;
        const why = new RegExp(`${place === "here" ? "a command in it sees" : "its own command was started with"} 1 variable that neither.*: ${each.name}`);
        await refuses(place === "here" ? look(id, ASKED, ...flags({ ...here, [each.name]: value })) : look(started(t, { ...command, [each.name]: value }), ASKED, ...flags(here)), why);
      }
    }
  });

  test("the names, as they were measured in a machine and in its fork: each the one that the run gave, in its one place", async (t) => {
    const FORK: Names = { host: "forklab-fork-a", startedAs: SOURCE.host };
    const fork = started(t, { HOSTNAME: SOURCE.host }, FORK.host);
    await lookFor(FORK, null, fork);
    const own = /not used: its own command was started with 1 variable that neither.*: HOSTNAME with another value than it should have\. No value/;
    const kernel = /not used: its kernel has another name than this run gave the machine/;
    // The right machine, and a question for another one.
    await refuses(lookFor({ host: FORK.host, startedAs: FORK.host }, null, fork), own);
    await refuses(lookFor({ host: FORK.host, startedAs: "forklab-other" }, null, fork), own);
    await refuses(lookFor(SOURCE, null, fork), kernel);
    // The right question, and another machine.
    await refuses(lookFor(FORK, null, started(t, { HOSTNAME: CANARY }, FORK.host)), own);
    await refuses(lookFor(FORK, null, started(t, { HOSTNAME: `${SOURCE.host} ` }, FORK.host)), own);
    await refuses(lookFor(FORK, null, started(t, { HOSTNAME: SOURCE.host }, CANARY)), kernel);
    await refuses(lookFor(FORK, null, started(t, {}, FORK.host, "--unset", "HOSTNAME")), /not used: its own command was not started with the one name that a machine gives it/);
    // What a command there sees has to be the name that the kernel has now, if it sees one: not even that of its source.
    for (const name of [SOURCE.host, CANARY, ""]) await refuses(lookFor(FORK, null, fork, ASKED, "--env", `HOSTNAME=${name}`), /not used: a command in it sees 1 variable that neither.*: HOSTNAME with another value than it should have\. No value/);
  });

  test("has no answer for a machine whose own command is another one", async (t) => {
    await refuses(look(machine(t), { ...ASKED, command: ["node", "-e", "0"] }), /its own command was not found in it within 5000 ms/);
  });
});
