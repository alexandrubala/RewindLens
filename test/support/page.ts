// The viewer without a browser: its own scripts, taken out of viewer/index.html, on a document that can do just what they
// need. What they build can then be read and searched. How it looks is not tested here.
import vm from "node:vm";
import { diagnose, type DiagnosisOptions } from "../../src/causal/diagnosis.ts";
import type { Branch, Job, Lab } from "../../src/causal/lab.ts";
import { sealDiagnosis, type DiagnosisReport } from "../../src/causal/report.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";
import { readViewer } from "../../src/viewer/viewer.ts";
import { createService, type Service } from "./simulated-applications.ts";

export const PAGE = readViewer();
export const scriptOf = (id: string, page = PAGE): string => new RegExp(`<script id="${id}"[^>]*>([^]*?)</script>`).exec(page)![1]!;

/** Both scripts, as constants of a function of their own, so that nothing of them stays in this process. */
export const { model, app } = vm.runInThisContext(`(() => {${scriptOf("model")}\n${scriptOf("app").replace(/^if \(typeof document.*$/m, "")}\nreturn { model: RewindModel, app: RewindApp };})`)() as { model: any; app: any };

export class FakeElement {
  readonly tag: string;
  readonly attributes = new Map<string, string>();
  readonly styles = new Map<string, string>();
  readonly listeners = new Map<string, ((event: any) => void)[]>();
  children: (FakeElement | string)[] = [];
  hidden = false;
  checked = false;
  value = "";
  files: unknown[] = [];
  readonly style = { setProperty: (name: string, value: string) => void this.styles.set(name, value) };
  readonly classList = { toggle: () => {} };
  constructor(tag: string) {
    this.tag = tag;
  }
  set className(value: string) {
    this.attributes.set("class", value);
  }
  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  get textContent(): string {
    return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
  }
  set textContent(value: string) {
    this.children = [value];
  }
  setAttribute(name: string, value: string) {
    if (typeof value !== "string") throw new TypeError(`${name} was given a ${typeof value}`);
    this.attributes.set(name, value);
  }
  append(...children: unknown[]) {
    for (const child of children) this.children.push(child instanceof FakeElement ? child : (child as { text: string }).text);
  }
  replaceChildren(...children: unknown[]) {
    this.children = [];
    this.append(...children);
  }
  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  fire(type: string) {
    for (const listener of this.listeners.get(type) ?? []) listener({ preventDefault: () => {} });
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 0 };
  }
  all(): FakeElement[] {
    return [this, ...this.children.flatMap((child) => (typeof child === "string" ? [] : child.all()))];
  }
  find(matches: (element: FakeElement) => boolean): FakeElement {
    const found = this.all().find(matches);
    if (found === undefined) throw new Error("no such element");
    return found;
  }
  button(text: string): FakeElement {
    return this.find(({ tag, textContent }) => tag === "button" && textContent === text);
  }
}

export interface OpenPage {
  readonly main: FakeElement;
  readonly problems: FakeElement;
  /** Everything a reader can see. */
  readonly text: () => string;
  readonly take: (files: { name: string; source: string }[]) => void;
  /** Lets the next timer run out. False when there is none. */
  readonly tick: () => boolean;
}

export function openPage({ embedded = "null", calm = true } = {}): OpenPage {
  const parts = Object.fromEntries(["main", "problems", "opened", "tip", "embedded"].map((id) => [id, new FakeElement("div")])) as Record<string, FakeElement>;
  parts["embedded"]!.textContent = embedded;
  const timers = new Map<number, () => void>();
  let count = 0;
  const window = {
    matchMedia: () => ({ matches: calm }),
    innerWidth: 1000,
    setTimeout: (work: () => void) => (timers.set(++count, work), count),
    clearTimeout: (id: number) => timers.delete(id),
  };
  const document = {
    getElementById: (id: string) => parts[id],
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => ({ text }),
    querySelectorAll: () => [],
    addEventListener: () => {},
    body: new FakeElement("body"),
  };
  const { take } = app.start({ document, window });
  const tick = () => {
    const [next] = timers;
    if (next === undefined) return false;
    timers.delete(next[0]);
    next[1]();
    return true;
  };
  return { main: parts["main"]!, problems: parts["problems"]!, text: () => parts["main"]!.textContent, take, tick };
}

/** MOCK without processes: the real service program, in this one. For tests that need a report and not how it came about. */
class InProcessLab implements Lab {
  readonly info = new MockLab().info;
  readonly forks = "rebuilt";
  readonly #running = new Map<string, { service: Service; app: string; jobs: Job[] }>();
  readonly #points = new Map<string, { app: string; jobs: Job[] }>();
  #count = 0;
  async start(name: string, source: string): Promise<Branch> {
    this.#running.set(name, { service: await createService(source), app: source, jobs: [] });
    return { id: `mock-${++this.#count}`, name };
  }
  async capture({ name }: Branch, point: string) {
    const { app: source, jobs } = this.#running.get(name)!;
    this.#points.set(point, { app: source, jobs: [...jobs] });
    return { id: point, name: point };
  }
  async fork({ id }: { id: string }, name: string): Promise<Branch> {
    const { app: source, jobs } = this.#points.get(id)!;
    const branch = await this.start(name, source);
    for (const job of jobs) await this.#running.get(name)!.service.run(job);
    return branch;
  }
  async send({ name }: Branch, job: Job) {
    const running = this.#running.get(name)!;
    running.jobs.push(job);
    return { code: 0, stdout: `REWIND-REPLAY ${job.nonce} ${JSON.stringify(await running.service.run(job))}\n`, stderr: "", timedOut: false };
  }
  async release(name: string) {
    return { removed: this.#running.delete(name) ? [name] : [], left: [] };
  }
  async cleanup() {
    return { removed: [...this.#running.keys()].filter((name) => this.#running.delete(name)), left: [] };
  }
}
export const inProcess = (): Lab => new InProcessLab();

export const RUN = { id: "20260101T000000Z-test", startedAt: "2026-01-01T00:00:00.000Z", durationMs: 1, maxParallel: 2, node: "v22", platform: "test" };

export async function diagnosisOf(incident: string, options: Partial<DiagnosisOptions> = {}): Promise<DiagnosisReport> {
  const { body, evidence } = await diagnose({
    lab: inProcess(), incident: incidentOf(incident), trace: readTrace(tracePath(incident)), emit: () => {},
    concurrency: 2, maxRuns: 2000, maxMs: 60_000, execTimeoutMs: 20_000, exact: false, ...options,
  });
  // As a file has it.
  return JSON.parse(JSON.stringify(sealDiagnosis(RUN, body, evidence)));
}
