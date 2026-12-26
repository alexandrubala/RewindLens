// A real Chromium for the tests of the two pages: without a window, with a new profile that is removed afterwards, and driven
// through a pipe, so that nothing listens on a port. It needs no package.
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";

/** `REWIND_CHROME`, or one that Playwright has put here, or one that is installed. */
function findChrome(): string | null {
  const cache = join(homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
  const inCache = (): string[] => {
    try {
      const shells = readdirSync(cache).filter((name) => name.startsWith("chromium_headless_shell-")).sort().reverse();
      return shells.flatMap((shell) => readdirSync(join(cache, shell)).filter((name) => name.startsWith("chrome-headless-shell-")).map((name) => join(cache, shell, name, "chrome-headless-shell")));
    } catch {
      return [];
    }
  };
  const onPath = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].flatMap((name) => (process.env["PATH"] ?? "").split(delimiter).map((folder) => join(folder, name)));
  const given = process.env["REWIND_CHROME"];
  for (const path of given !== undefined ? [given] : [...inCache(), ...onPath, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]) {
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {}
  }
  return null;
}
const CHROME = findChrome();

/** Why these tests are left out, or false. With `REWIND_BROWSER=required` none is: there, they fail without a browser. */
export const withoutBrowser: string | false = CHROME !== null || process.env["REWIND_BROWSER"] === "required" ? false : "NOT TESTED: no Chrome or Chromium here. Name one with REWIND_CHROME";

type Answer = any;

export class Browser {
  readonly #child: ChildProcess;
  readonly #profile: string;
  readonly #waiting = new Map<number, { resolve: (answer: Answer) => void; reject: (error: Error) => void }>();
  readonly #listeners = new Set<(message: Answer) => void>();
  #last = 0;

  private constructor(child: ChildProcess, profile: string) {
    this.#child = child;
    this.#profile = profile;
    let text = "";
    (child.stdio[4] as Readable).setEncoding("utf8").on("data", (chunk: string) => {
      const parts = (text + chunk).split("\0");
      text = parts.pop()!;
      for (const message of parts.map((part) => JSON.parse(part) as Answer)) {
        const waiting = this.#waiting.get(message.id);
        this.#waiting.delete(message.id);
        if (waiting === undefined) for (const listener of this.#listeners) listener(message);
        else if (message.error) waiting.reject(new Error(message.error.message));
        else waiting.resolve(message.result);
      }
    });
    child.on("exit", (code, signal) => {
      for (const { reject } of this.#waiting.values()) reject(new Error(`the browser ended: ${signal ?? code}`));
      this.#waiting.clear();
    });
  }

  static async launch(): Promise<Browser> {
    if (CHROME === null) throw new Error("there is no Chrome or Chromium here. Name one with REWIND_CHROME");
    const profile = await mkdtemp(join(tmpdir(), "rewindlens-browser-"));
    const args = ["--headless", "--remote-debugging-pipe", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-extensions", "--use-mock-keychain", "--password-store=basic", "--mute-audio"];
    const child = spawn(CHROME, args, { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    const browser = new Browser(child, profile);
    await browser.send("Browser.getVersion");
    return browser;
  }

  async close(): Promise<void> {
    const ended = new Promise((resolve) => (this.#child.exitCode === null ? this.#child.once("exit", resolve) : resolve(null)));
    await this.send("Browser.close").catch(() => {});
    const late = setTimeout(() => this.#child.kill("SIGKILL"), 5000);
    await ended;
    clearTimeout(late);
    await rm(this.#profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  send(method: string, params: object = {}, sessionId?: string): Promise<Answer> {
    const id = ++this.#last;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      (this.#child.stdio[3] as Writable).write(`${JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) })}\0`);
    });
  }

  /** Opens a file of this computer in a tab that shares nothing with another. */
  async open(path: string, { width = 1280, height = 900, dark = false, calm = true }: { width?: number; height?: number; dark?: boolean; calm?: boolean } = {}): Promise<Page> {
    const { browserContextId } = await this.send("Target.createBrowserContext");
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    const page = new Page((method, params) => this.send(method, params, sessionId));
    this.#listeners.add((message) => message.sessionId === sessionId && page.heard(message));
    await Promise.all(["Page.enable", "Runtime.enable", "Log.enable", "Network.enable", "DOM.enable"].map((each) => page.send(each)));
    await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }, { name: "prefers-reduced-motion", value: calm ? "reduce" : "no-preference" }] });
    const loaded = page.next("Page.loadEventFired");
    await page.send("Page.navigate", { url: pathToFileURL(path).href });
    await loaded;
    return page;
  }
}

const KEYS: Readonly<Record<string, { code: string; key: string; windowsVirtualKeyCode: number; text?: string }>> = {
  Tab: { code: "Tab", key: "Tab", windowsVirtualKeyCode: 9 },
  Enter: { code: "Enter", key: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Space: { code: "Space", key: " ", windowsVirtualKeyCode: 32, text: " " },
  ArrowRight: { code: "ArrowRight", key: "ArrowRight", windowsVirtualKeyCode: 39 },
  ArrowDown: { code: "ArrowDown", key: "ArrowDown", windowsVirtualKeyCode: 40 },
};

export class Page {
  readonly send: (method: string, params?: object) => Promise<Answer>;
  /** What the page asked for, and what it complained about: both have to stay empty. */
  readonly requests: string[] = [];
  readonly errors: string[] = [];
  readonly #next = new Map<string, () => void>();

  constructor(send: (method: string, params?: object) => Promise<Answer>) {
    this.send = send;
  }

  heard({ method, params }: Answer): void {
    if (method === "Runtime.exceptionThrown") this.errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    if (method === "Log.entryAdded" && params.entry.level === "error") this.errors.push(params.entry.text);
    if (method === "Runtime.consoleAPICalled" && params.type === "error") this.errors.push(JSON.stringify(params.args));
    if (method === "Network.requestWillBeSent" && !/^(?:file|data|blob):/.test(params.request.url)) this.requests.push(params.request.url);
    this.#next.get(method)?.();
  }

  next(method: string): Promise<void> {
    return new Promise((resolve) => this.#next.set(method, resolve));
  }

  /** What an expression comes to in the page. A promise is waited for. */
  async evaluate<Value = Answer>(expression: string): Promise<Value> {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value as Value;
  }

  /** Asks until it is so. */
  async until(expression: string): Promise<void> {
    for (let tries = 0; tries < 200; tries++) {
      if (await this.evaluate(`Boolean(${expression})`)) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`the page never came to: ${expression}`);
  }

  /** As a person does with the file dialog of the first input for files. */
  async choose(...paths: string[]): Promise<void> {
    const { root } = await this.send("DOM.getDocument");
    const { nodeId } = await this.send("DOM.querySelector", { nodeId: root.nodeId, selector: "input[type=file]" });
    await this.send("DOM.setFileInputFiles", { files: paths, nodeId });
  }

  async press(key: string, { shift = false } = {}): Promise<void> {
    const pressed = KEYS[key]!;
    await this.send("Input.dispatchKeyEvent", { type: pressed.text === undefined ? "rawKeyDown" : "keyDown", modifiers: shift ? 8 : 0, ...pressed });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: shift ? 8 : 0, ...pressed });
  }

  async screenshot(): Promise<Buffer> {
    return Buffer.from((await this.send("Page.captureScreenshot", { format: "png" })).data, "base64");
  }
}
