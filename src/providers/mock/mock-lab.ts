import { spawn, type ChildProcess } from "node:child_process";
import { REPLAY_COMMAND, replayInput, serviceCommand, type Branch, type CapturedPoint, type Job, type Lab } from "../../causal/lab.ts";
import type { CleanupReceipt, ExecResult, ProviderInfo } from "../provider.ts";

const LIMITS = ["--max-old-space-size=128", "--permission"];
/** Ends the service when RewindLens goes away, however it goes: its end of this pipe closes with it. */
const END_WITH_PARENT = `data:text/javascript,${encodeURIComponent('process.stdin.on("end", () => process.exit(0)).resume();')}`;
const START_MS = 20_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

interface Running {
  readonly branch: Branch;
  readonly app: string;
  readonly child: ChildProcess;
  readonly port: number;
  /** Every job so far, which is all it takes to get another process to the same state. */
  readonly jobs: Job[];
}

/**
 * MOCK. No virtual machine and no memory snapshot: an application is a Node process on this computer, a point is the
 * list of jobs that led to it, and a fork is a new process that is given those jobs again. The processes, the scheduler
 * and the replays are real. That a running process can be captured is exactly what this does not show, and a fork says so
 * itself: its instance id is not the source's.
 */
export class MockLab implements Lab {
  readonly info: ProviderInfo = {
    kind: "mock",
    label: "MOCK: local processes, state rebuilt by replay, no Virtax and no memory capture",
    live: false,
    capturesMemory: false,
  };
  readonly forks = "rebuilt";
  readonly #running = new Map<string, Running>();
  readonly #points = new Map<string, { app: string; jobs: readonly Job[] }>();
  #count = 0;

  async start(name: string, app: string): Promise<Branch> {
    if (this.#running.has(name)) throw new Error(`there is a branch ${name} already`);
    const [, ...args] = serviceCommand(0, app);
    // No permission to read or write any file, and an environment written out in full.
    const child = spawn(process.execPath, [...LIMITS, "--import", END_WITH_PARENT, ...args], { env: { TZ: "UTC", LANG: "C" }, stdio: ["pipe", "pipe", "pipe"] });
    const branch = { id: `mock-process-${++this.#count}`, name };
    const half = { branch, app, child, port: 0, jobs: [] };
    this.#running.set(name, half);
    const port = await listeningPort(child, name);
    this.#running.set(name, { ...half, port });
    return branch;
  }

  async capture(branch: Branch, name: string): Promise<CapturedPoint> {
    const { app, jobs } = this.#of(branch);
    const point = { id: `mock-recording-${name}`, name };
    this.#points.set(point.id, { app, jobs: [...jobs] });
    return point;
  }

  async fork(point: CapturedPoint, name: string): Promise<Branch> {
    const recorded = this.#points.get(point.id);
    if (recorded === undefined) throw new Error(`no such point: ${point.id}`);
    const branch = await this.start(name, recorded.app);
    for (const job of recorded.jobs) {
      const { code, stderr } = await this.send(branch, job, START_MS);
      if (code !== 0) throw new Error(`${name} could not be led to the recorded state: ${stderr.trim().slice(-300)}`);
    }
    return branch;
  }

  async send(branch: Branch, job: Job, timeoutMs: number): Promise<ExecResult> {
    const { port, jobs } = this.#of(branch);
    // Looking changes nothing, so it is nothing to do again.
    if (job.events.length > 0 || job.patch !== null) jobs.push(job);
    const [, ...args] = REPLAY_COMMAND;
    const child = spawn(process.execPath, [...LIMITS, ...args], { env: { TZ: "UTC", LANG: "C" }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const collect = (chunk: string, into: "stdout" | "stderr") => {
      if (into === "stdout") stdout += chunk;
      else stderr += chunk;
      if (stdout.length + stderr.length > MAX_OUTPUT_BYTES) child.kill("SIGKILL");
    };
    child.stdout.setEncoding("utf8").on("data", (chunk) => collect(chunk, "stdout"));
    child.stderr.setEncoding("utf8").on("data", (chunk) => collect(chunk, "stderr"));
    child.stdin.on("error", () => {});
    child.stdin.end(replayInput(port, job));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    try {
      const code = await new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
      return { code, stdout, stderr, timedOut };
    } finally {
      clearTimeout(timer);
    }
  }

  async release(name: string): Promise<CleanupReceipt> {
    const running = this.#running.get(name);
    if (running === undefined) return { removed: [], left: [] };
    const { branch, child } = running;
    try {
      await ended(child);
      this.#running.delete(name);
      return { removed: [branch.id], left: [] };
    } catch (error) {
      return { removed: [], left: [{ id: branch.id, why: String(error) }] };
    }
  }

  async cleanup(): Promise<CleanupReceipt> {
    const receipts = await Promise.all([...this.#running.keys()].map((name) => this.release(name)));
    this.#points.clear();
    return { removed: receipts.flatMap(({ removed }) => removed), left: receipts.flatMap(({ left }) => left) };
  }

  #of(branch: Branch): Running {
    const running = this.#running.get(branch.name);
    if (running === undefined || running.branch.id !== branch.id) throw new Error(`no such branch: ${branch.id}`);
    const { exitCode, signalCode } = running.child;
    if (exitCode !== null || signalCode !== null) throw new Error(`the process of ${branch.name} has ended with ${signalCode ?? `code ${exitCode}`}`);
    return running;
  }
}

async function listeningPort(child: ChildProcess, name: string): Promise<number> {
  return await new Promise((resolve, reject) => {
    let output = "";
    let errors = "";
    const timer = setTimeout(() => reject(new Error(`${name} did not start within ${START_MS} ms`)), START_MS);
    const fail = (why: string) => {
      clearTimeout(timer);
      reject(new Error(`${name} did not start: ${why}`));
    };
    child.on("error", (error) => fail(error.message));
    child.on("close", (code) => fail(`it ended with ${code === null ? "a signal" : `code ${code}`}: ${errors.trim().slice(-300)}`));
    child.stdin?.on("error", () => {});
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (errors = (errors + chunk).slice(-4000)));
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      const line = /^\{"listening":(\d+)\}$/m.exec(output);
      if (line === null) return;
      clearTimeout(timer);
      resolve(Number(line[1]));
    });
  });
}

/** Only ever a process this lab started. */
async function ended(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the process did not end within 5000 ms of being killed")), 5000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGKILL");
  });
}
