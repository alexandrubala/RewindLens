// What the look inside a machine finds in a real Linux: a container on this computer, from the image that PostgreSQL's machines have.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, test, type TestContext } from "node:test";
import { LOCAL_GUEST_IMAGE } from "../../src/providers/container/container-lab.ts";
import type { ExecResult } from "../../src/providers/provider.ts";
import type { Asked } from "../../src/providers/virtax/as-asked.ts";
import { assertClean } from "../../src/providers/virtax/inside.ts";
import { docker, withoutPostgres } from "../support/containers.ts";

const CANARY = "canary-value-that-must-not-show";
const COMMAND = ["node", "-e", "setInterval(() => {}, 1000); // żółć"];
const ENV = { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", LANG: "en_US.utf8" };
const ASKED: Asked = { command: COMMAND, env: ENV, workdir: "/", user: null, stopSignal: null };

function machine(t: TestContext, ...more: string[]): string {
  const id = docker("run", "--detach", "--rm", "--init", "--pull", "never", "--network", "none", ...more, LOCAL_GUEST_IMAGE, ...COMMAND);
  t.after(() => void docker("rm", "--force", id));
  return id;
}

const look = async (id: string, asked: Asked = ASKED, ...more: string[]) =>
  await assertClean("one", asked, async (command, { input }) => await new Promise<ExecResult>((resolve) => {
    const child = spawn("docker", ["exec", "--interactive", ...more, id, ...command], { stdio: ["pipe", "pipe", "pipe"] });
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr, timedOut: false, signal: null }));
    child.stdin.end(input);
  }));
const refuses = async (work: Promise<void>, why: RegExp) =>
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

  test("has no answer for a machine whose own command is another one", async (t) => {
    await refuses(look(machine(t), { ...ASKED, command: ["node", "-e", "0"] }), /its own command was not found in it within 5000 ms/);
  });
});
