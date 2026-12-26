import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import type { Adapter } from "../../causal/adapter.ts";
import type { Branch } from "../../causal/lab.ts";
import { UsageError } from "../../core/usage-error.ts";
import { END_WITH_PARENT, ended, RebuiltLab } from "../mock/rebuilt-lab.ts";
import type { CleanupReceipt, ProviderInfo } from "../provider.ts";

const run = promisify(execFile);

/** What `npm run guest:build` makes from guest/postgres. */
export const LOCAL_GUEST_IMAGE = "rewindlens-guest-postgres:local";
export const CONTAINER_LABEL = "rewindlens-run";
/** Not published: only what runs in the container can reach it. */
const PORT = 8080;

/** Nothing published, no network but loopback, no rights, nothing to write to but memory, and a limit on everything. */
const LIMITS: readonly string[] = [
  "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--memory", "768m", "--cpus", "2", "--pids-limit", "128",
  "--tmpfs", "/tmp:size=64m", "--tmpfs", "/var/lib/postgresql/rewind:size=384m,uid=70,gid=70,mode=0700",
];

export interface ContainerLabOptions {
  readonly adapter?: Adapter;
  /** On this computer already. It is never pulled. */
  readonly image?: string;
  /** Unique to this run. Everything made carries it as a label, and cleanup asks for that label once more. */
  readonly runId: string;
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

  constructor({ adapter, image = LOCAL_GUEST_IMAGE, runId }: ContainerLabOptions) {
    super(adapter);
    this.#image = image;
    this.#runId = runId;
  }

  /** All of `docker run`. Written out here so that a test can hold it to what is promised. */
  static runArguments(id: string, runId: string, image: string, serve: readonly string[]): string[] {
    return ["run", "--interactive", "--rm", "--init", "--pull", "never", "--name", id, "--label", `${CONTAINER_LABEL}=${runId}`, ...LIMITS, "--entrypoint", "node", image, "--import", END_WITH_PARENT, ...serve.slice(1)];
  }

  protected serve(name: string) {
    const id = `rewindlens-${this.#runId}-${name}`;
    return { id, spawn: (app: string): ChildProcess => spawn("docker", ContainerLab.runArguments(id, this.#runId, this.#image, this.adapter.serve(PORT, app)), { stdio: ["pipe", "pipe", "pipe"] }) };
  }

  protected ask({ id }: Branch): ChildProcess {
    return spawn("docker", ["exec", "--interactive", id, ...this.adapter.ask], { stdio: ["pipe", "pipe", "pipe"] });
  }

  protected async end({ id }: Branch, child: ChildProcess): Promise<void> {
    // Also when it is gone already, as after its command ended by itself. What counts is what is listed afterwards.
    await run("docker", ["rm", "--force", "--volumes", id]).catch(() => {});
    await ended(child);
    if ((await listed("--filter", `name=^/?${id}$`)).length > 0) throw new Error("the container is still listed after its removal");
  }

  /** Asks for the label at the end, so that a container this object has lost sight of is found too. */
  override async cleanup(): Promise<CleanupReceipt> {
    const { removed, left } = await super.cleanup();
    for (const id of await listed("--filter", `label=${CONTAINER_LABEL}=${this.#runId}`)) {
      await run("docker", ["rm", "--force", "--volumes", id]).then(
        () => removed.push(id),
        (error: unknown) => left.push({ id, why: String(error) }),
      );
    }
    return { removed, left };
  }
}

async function listed(...filters: string[]): Promise<string[]> {
  const { stdout } = await run("docker", ["ps", "--all", "--no-trunc", "--format", "{{.Names}}", ...filters]);
  return stdout.split("\n").filter((line) => line !== "");
}

/** The id of the image, which is a digest of all that is in it. Says what to do when there is no image or no Docker. */
export async function localImage(image: string): Promise<string> {
  try {
    return (await run("docker", ["image", "inspect", "--format", "{{.Id}}", image], { timeout: 20_000 })).stdout.trim();
  } catch (error) {
    const { code, stderr } = error as { code?: unknown; stderr?: string };
    if (code === "ENOENT") throw new UsageError("this needs Docker, and there is no `docker` command here");
    if (/no such image/i.test(stderr ?? "")) throw new UsageError(`there is no image ${image} on this computer. Build it first: npm run guest:build`);
    throw new UsageError(`Docker does not answer: ${(stderr ?? String(error)).trim().split("\n")[0]}`);
  }
}
