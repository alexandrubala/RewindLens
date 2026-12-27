import { execFile, spawn, type ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { Adapter } from "../../causal/adapter.ts";
import type { Branch } from "../../causal/lab.ts";
import { UsageError } from "../../core/usage-error.ts";
import { END_WITH_PARENT, ended, RebuiltLab } from "../mock/rebuilt-lab.ts";
import type { Labelled } from "../leftovers.ts";
import type { CleanupReceipt, ProviderInfo } from "../provider.ts";

const run = promisify(execFile);

/** What `npm run guest:build` makes from guest/postgres. Images made before it had users of its own have another name. */
export const LOCAL_GUEST_IMAGE = "rewindlens-guest-postgres:hardened";
export const CONTAINER_LABEL = "rewindlens-run";
/** Longest wait for an answer of Docker itself. One that hangs would keep a run from ever ending. */
const ASKING_MS = 20_000;
/** Not published: only what runs in the container can reach it. */
const PORT = 8080;

/**
 * Nothing published, no network but loopback, nothing to write to but memory, and a limit on everything. Of root's rights
 * three are left: to become another user, with that user's groups, and to give files away. The agent starts with them, and
 * has none from the moment the application runs.
 */
const LIMITS: readonly string[] = [
  "--network", "none", "--read-only", "--cap-drop", "ALL", "--cap-add", "CHOWN", "--cap-add", "SETGID", "--cap-add", "SETUID", "--security-opt", "no-new-privileges",
  "--memory", "768m", "--cpus", "2", "--pids-limit", "128", "--tmpfs", "/tmp:size=64m", "--tmpfs", "/var/lib/rewind:size=384m,mode=0711",
];

/** Neither may be taken for an option of `docker`, or for a pattern where a container is looked up. */
const usable = (what: string, form: RegExp, value: string): string => {
  if (!form.test(value)) throw new UsageError(`${JSON.stringify(value)} is no usable ${what}`);
  return value;
};
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,299}$/;

export interface ContainerLabOptions {
  readonly adapter?: Adapter;
  /** On this computer already. It is never pulled. */
  readonly image?: string;
  /** Unique to this run. Everything made carries it as a label, and cleanup asks for that label once more. */
  readonly runId: string;
  /** Longest wait for one answer of Docker, other than to a start or a job. */
  readonly askingMs?: number;
}

/**
 * The guest image in containers on this computer, with the very commands a microVM gets. So the application, its database
 * and the replays are the real ones. What a container cannot do is capture memory: forks are rebuilt, as on MOCK, and
 * nothing seen here is evidence of a captured process, connection or transaction.
 */
export class ContainerLab extends RebuiltLab {
  static readonly label = "LOCAL CONTAINERS: the guest image itself, state rebuilt by replay, no Virtax and no memory capture";
  readonly info: ProviderInfo = { kind: "mock", label: ContainerLab.label, live: false, capturesMemory: false };
  protected readonly startMs = 60_000;
  readonly #image: string;
  readonly #runId: string;
  readonly #askingMs: number;

  constructor({ adapter, image = LOCAL_GUEST_IMAGE, runId, askingMs = ASKING_MS }: ContainerLabOptions) {
    super(adapter);
    this.#askingMs = askingMs;
    this.#image = usable("image reference", IMAGE, image);
    this.#runId = usable("run id", NAME, runId);
  }

  /** All of `docker run`. Written out here so that a test can hold it to what is promised. */
  static runArguments(id: string, runId: string, image: string, serve: readonly string[]): string[] {
    return ["run", "--interactive", "--rm", "--pull", "never", "--name", id, "--label", `${CONTAINER_LABEL}=${runId}`, ...LIMITS, "--entrypoint", "node", image, "--import", END_WITH_PARENT, ...serve.slice(1)];
  }

  protected serve(name: string) {
    const id = `rewindlens-${this.#runId}-${usable("name of a branch", NAME, name)}`;
    return { id, spawn: (app: string): ChildProcess => spawn("docker", ContainerLab.runArguments(id, this.#runId, this.#image, this.adapter.serve(PORT, app, true)), { stdio: ["pipe", "pipe", "pipe"] }) };
  }

  protected ask({ id }: Branch): ChildProcess {
    return spawn("docker", ["exec", "--interactive", id, ...this.adapter.ask], { stdio: ["pipe", "pipe", "pipe"] });
  }

  protected async end({ id }: Branch, child: ChildProcess): Promise<void> {
    // First, so that it cannot ask for a container any more once they are looked up.
    await ended(child);
    const { left } = await this.#clear((name) => name === id);
    if (left.length > 0) throw new Error("the container is still listed after its removal");
  }

  /** Asks for the label once more, so that a container this object has lost sight of is found too, or one that came up late. */
  override async cleanup(): Promise<CleanupReceipt> {
    const { removed, left } = await super.cleanup();
    try {
      const rest = await this.#clear(() => true);
      return { removed: [...removed, ...rest.removed], left: rest.left.map((id) => left.find((each) => each.id === id) ?? { id, why: "it is still listed after its removal" }) };
    } catch (error) {
      return { removed, left: [...left, { id: `what is labelled ${CONTAINER_LABEL}=${this.#runId}`, why: String(error) }] };
    }
  }

  /**
   * Removes those containers of this run that are wanted gone, and asks until none is listed any more. They are found by the
   * run's label, and removed by an id that no other container ever has. So one of the same name that somebody else made, for
   * which this run's own could not be started, is left alone.
   */
  async #clear(wanted: (name: string) => boolean): Promise<{ removed: string[]; left: string[] }> {
    const seen = new Set<string>();
    // Docker may hang. Then this ends too, and says what it does not know to be gone.
    const limit = { timeout: this.#askingMs, killSignal: "SIGKILL" } as const;
    const until = performance.now() + 3 * this.#askingMs;
    for (let tries = 0; ; tries++) {
      const { stdout } = await run("docker", ["ps", "--all", "--no-trunc", "--format", "{{.ID}} {{.Names}}", "--filter", `label=${CONTAINER_LABEL}=${this.#runId}`], limit).catch((error: unknown) => {
        throw (error as { killed?: boolean }).killed ? new Error(`Docker did not answer within ${this.#askingMs} ms`) : error;
      });
      const found = stdout.split("\n").filter((line) => line !== "").map((line) => line.split(" ") as [container: string, name: string]).filter(([, name]) => wanted(name));
      if (found.length === 0 || tries === 20 || performance.now() > until) return { removed: [...seen].filter((name) => !found.some((each) => each[1] === name)), left: found.map(([, name]) => name) };
      if (tries > 0) await sleep(250);
      for (const [container, name] of found) {
        seen.add(name);
        // It may be on its way out already, as after its command ended by itself. What counts is what is listed next.
        await run("docker", ["rm", "--force", "--volumes", container], limit).catch(() => {});
      }
    }
  }
}

/** The containers of any run on this computer. It only asks. */
export async function containersOf(): Promise<Labelled[]> {
  const { stdout } = await run("docker", ["ps", "--all", "--no-trunc", "--format", `{{.ID}} {{.Names}} {{.State}} {{.Label "${CONTAINER_LABEL}"}}`, "--filter", `label=${CONTAINER_LABEL}`], { timeout: ASKING_MS }).catch(notAnswering);
  return stdout.split("\n").filter((line) => line !== "").map((line) => {
    const [id = "", name = "", state = "", ...label] = line.split(" ");
    return { run: label.join(" "), type: "container", id, name, state };
  });
}

const notAnswering = (error: unknown): never => {
  const { code, stderr } = error as { code?: unknown; stderr?: string };
  if (code === "ENOENT") throw new UsageError("this needs Docker, and there is no `docker` command here");
  throw new UsageError(`Docker does not answer: ${(stderr || String(error)).trim().split("\n")[0]}`);
};

/** The id of the image, which is a digest of all that is in it. Says what to do when there is no image or no Docker. */
export async function localImage(image: string): Promise<string> {
  usable("image reference", IMAGE, image);
  try {
    return (await run("docker", ["image", "inspect", "--format", "{{.Id}}", image], { timeout: ASKING_MS })).stdout.trim();
  } catch (error) {
    if (/no such image/i.test((error as { stderr?: string }).stderr ?? "")) throw new UsageError(`there is no image ${image} on this computer. Build it first: npm run guest:build`);
    return notAnswering(error);
  }
}
