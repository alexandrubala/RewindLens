import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import type { Adapter } from "../../causal/adapter.ts";
import type { Branch } from "../../causal/lab.ts";
import type { ProviderInfo } from "../provider.ts";
import { END_WITH_PARENT, ended, RebuiltLab } from "./rebuilt-lab.ts";

const LIMITS = ["--max-old-space-size=128", "--permission"];
/** An environment written out in full. */
const BARE: SpawnOptions = { env: { TZ: "UTC", LANG: "C" }, stdio: ["pipe", "pipe", "pipe"] };

/**
 * MOCK. No virtual machine and no memory snapshot: an application is a Node process on this computer, and forks are
 * rebuilt. The processes, the scheduler and the replays are real. That a running process can be captured is exactly what
 * this does not show.
 */
export class MockLab extends RebuiltLab {
  readonly info: ProviderInfo = {
    kind: "mock",
    label: "MOCK: local processes, state rebuilt by replay, no Virtax and no memory capture",
    live: false,
    capturesMemory: false,
  };
  protected readonly startMs = 20_000;
  #count = 0;

  constructor(adapter?: Adapter) {
    super(adapter);
    if (this.adapter.needs.length > 0) throw new Error(`MOCK has only Node, and this application needs ${this.adapter.needs.join(" and ")} as well`);
  }

  protected serve(_name: string) {
    // No permission to read or write any file.
    return {
      id: `mock-process-${++this.#count}`,
      spawn: (app: string): ChildProcess => spawn(process.execPath, [...LIMITS, "--import", END_WITH_PARENT, ...this.adapter.serve(0, app, true).slice(1)], BARE),
    };
  }

  protected ask(_branch: Branch): ChildProcess {
    return spawn(process.execPath, [...LIMITS, ...this.adapter.ask.slice(1)], BARE);
  }

  protected async end(_branch: Branch, child: ChildProcess): Promise<void> {
    await ended(child);
  }
}
