import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tasksAdapter, type Adapter } from "../../causal/adapter.ts";
import type { Branch, CapturedPoint, Job, Lab } from "../../causal/lab.ts";
import { quoted } from "../../core/foreign.ts";
import type { CleanupReceipt, ExecResult, ProviderInfo } from "../provider.ts";

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** The line that names the port is much shorter. */
const MOST_LINE = 4096;

/**
 * Ends what it is loaded into when RewindLens goes away, however it goes: its end of this pipe closes with it. The first line
 * that comes in is the secret of this one process, and is kept for whoever takes it.
 */
export const END_WITH_PARENT = `data:text/javascript,${encodeURIComponent(`
let said = "";
globalThis.rewindSecret = new Promise((take) => process.stdin.setEncoding("utf8").on("data", (chunk) => {
  if (said === null) return;
  said += chunk;
  if (!said.includes("\\n")) return;
  take(said.split("\\n")[0]);
  said = null;
}).on("end", () => process.exit(0)));
`)}`;

interface Running {
  readonly branch: Branch;
  readonly app: string;
  readonly child: ChildProcess;
  readonly port: number;
  /** Known to this process and to the application's host alone. It never stands in a command, an environment, an event or a report. */
  readonly secret: string;
  /** Every job so far, which is all it takes to get another process to the same state. */
  readonly jobs: Job[];
}

/**
 * A lab without memory capture: a point is the list of jobs that led to it, and a fork is a new application that is given
 * those jobs again. A fork says so itself: neither its instance id nor its continuity is the source's.
 */
export abstract class RebuiltLab implements Lab {
  abstract readonly info: ProviderInfo;
  readonly forks = "rebuilt";
  readonly adapter: Adapter;
  protected abstract readonly startMs: number;
  readonly #running = new Map<string, Running>();
  readonly #points = new Map<string, { app: string; jobs: readonly Job[] }>();

  constructor(adapter: Adapter = tasksAdapter) {
    this.adapter = adapter;
  }

  /** Starts the application's host. It says `{"listening":<port>}` on standard output once it takes jobs. */
  protected abstract serve(name: string): { readonly id: string; readonly spawn: (app: string) => ChildProcess };
  /** Starts the command that hands over one job, which it gets on standard input. */
  protected abstract ask(branch: Branch): ChildProcess;
  /** Rejects unless nothing of it is left. Only ever told of what this lab started. */
  protected abstract end(branch: Branch, child: ChildProcess): Promise<void>;

  async start(name: string, app: string): Promise<Branch> {
    if (this.#running.has(name)) throw new Error(`there is a branch ${name} already`);
    const { id, spawn } = this.serve(name);
    const branch = { id, name };
    const half = { branch, app, child: spawn(app), port: 0, secret: randomBytes(32).toString("hex"), jobs: [] };
    this.#running.set(name, half);
    half.child.stdin?.on("error", () => {}).write(`${half.secret}\n`);
    const port = await listeningPort(half.child, name, this.startMs);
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
      const { code, stderr } = await this.send(branch, job, this.startMs);
      if (code !== 0) throw new Error(`${name} could not be led to the recorded state: ${quoted(stderr.trim().slice(-300))}`);
    }
    return branch;
  }

  async send(branch: Branch, job: Job, timeoutMs: number): Promise<ExecResult> {
    const { port, secret, jobs } = this.#of(branch);
    // Looking changes nothing, so it is nothing to do again.
    if (job.events.length > 0 || job.patch !== null) jobs.push(job);
    const child = this.ask(branch);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const collect = (chunk: string, into: "stdout" | "stderr") => {
      if (into === "stdout") stdout += chunk;
      else stderr += chunk;
      if (stdout.length + stderr.length > MAX_OUTPUT_BYTES) child.kill("SIGKILL");
    };
    child.stdout!.setEncoding("utf8").on("data", (chunk) => collect(chunk, "stdout"));
    child.stderr!.setEncoding("utf8").on("data", (chunk) => collect(chunk, "stderr"));
    child.stdin!.on("error", () => {});
    child.stdin!.end(this.adapter.question(port, job, secret));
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
      await this.end(branch, child);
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

async function listeningPort(child: ChildProcess, name: string, startMs: number): Promise<number> {
  return await new Promise((resolve, reject) => {
    let output = "";
    let errors = "";
    const timer = setTimeout(() => reject(new Error(`${name} did not start within ${startMs} ms`)), startMs);
    const fail = (why: string) => {
      clearTimeout(timer);
      reject(new Error(`${name} did not start: ${why}`));
    };
    child.on("error", (error) => fail(error.message));
    child.on("close", (code) => fail(`it ended with ${code === null ? "a signal" : `code ${code}`}: ${quoted(errors.trim().slice(-300))}`));
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (errors = (errors + chunk).slice(-4000)));
    const hear = (chunk: string) => {
      const lines = (output + chunk).split("\n");
      // Only a line that is still going on is kept, and no more of it than tells that it is none of interest.
      output = lines.pop()!.slice(0, MOST_LINE);
      const port = lines.map((line) => /^\{"listening":(\d+)\}\r?$/.exec(line)?.[1]).find((found) => found !== undefined);
      if (port === undefined) return;
      clearTimeout(timer);
      // Whatever it says from now on is let through and kept nowhere, so that it can neither fill this process nor block.
      child.stdout!.off("data", hear).resume();
      resolve(Number(port));
    };
    child.stdout!.setEncoding("utf8").on("data", hear);
  });
}

/** Ends a process this lab started, and waits until it has. */
export async function ended(child: ChildProcess): Promise<void> {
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
