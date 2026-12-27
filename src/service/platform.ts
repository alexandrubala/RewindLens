import type { Adapter } from "../causal/adapter.ts";
import type { Lab } from "../causal/lab.ts";
import type { Deadline } from "../core/deadline.ts";
import { UsageError } from "../core/usage-error.ts";
import { MockLab } from "../providers/mock/mock-lab.ts";
import type { CleanupReceipt } from "../providers/provider.ts";
import type { ProcessId } from "../providers/virtax/journal.ts";
import { stillGoing } from "../providers/virtax/recovery.ts";

export interface PlatformJob {
  readonly id: string;
  readonly adapter: Adapter;
  readonly deadline: Deadline;
  readonly signal: AbortSignal;
}

/** What is known of a job whose worker is gone. */
export interface LostJob {
  readonly id: string;
  readonly worker: ProcessId;
  readonly things: readonly { readonly kind: string; readonly name: string; readonly id: string | null }[];
}

/** Where the machines of tenants run. Only a worker ever has one: no tenant reaches it, nor anything it holds, such as a key. */
export interface Platform {
  readonly name: string;
  /** Whether its machines are on a cluster, where others would be beside them. */
  readonly real: boolean;
  /** Why it cannot run applications of this kind, or null. */
  cannot(adapter: Adapter): string | null;
  open(job: PlatformJob): Lab;
  /** Removes what is left of a job. `settled` when nothing that was asked for without an answer can come any more. */
  recover(job: LostJob): Promise<CleanupReceipt & { readonly settled: boolean }>;
}

/**
 * What a cluster would have to keep tenants to, or to vouch for, before they could share it. None of it can be shown with what
 * there is: the API of the installed SDK, 0.1.21, has no field and no call for any of these, and the vendor's documents do not
 * promise them. A count of machines that this program keeps is no substitute, since one machine can take all of a disk's or a
 * network's time from the others.
 */
export const NOT_VOUCHED_FOR: Readonly<Record<string, string>> = {
  "storage of each tenant": "a disk has a size, and nothing limits what all disks of one tenant take up in the pool",
  "network bandwidth": "no machine or network can be given a limit",
  "disk operations per second": "no machine or disk can be given a limit",
  "physical room": "workers say how much is free at one moment. No call reserves it, and what a snapshot takes up is not said",
  "isolation from the host": "no answer of the API says whether a machine without a way out can still reach services of its host",
  "a key for each tenant": "a key is for all of the cluster, and none can be made here that reaches one tenant's things alone",
  "erasing": "nothing says when the memory and the disks of a removed snapshot are overwritten, or whether they are encrypted",
};

/** There is no option that changes this, and nobody's word does. It takes a version that can show each of them on the cluster itself. */
export function assertMayServe(platform: Pick<Platform, "name" | "real">): void {
  if (platform.real !== false) {
    throw new UsageError(`tenants cannot share ${platform.name}. Nothing here can show that it keeps them apart in: ${Object.keys(NOT_VOUCHED_FOR).join(", ")}. Nothing was made`);
  }
}

/** Processes of this computer. Each ends with the worker that began it, however that one ends. */
export class MockPlatform implements Platform {
  readonly name = "mock";
  readonly real = false;

  cannot({ needs }: Adapter): string | null {
    return needs.length === 0 ? null : `it needs ${needs.join(" and ")}, and mock has only Node`;
  }

  open({ adapter }: PlatformJob): Lab {
    return new MockLab(adapter);
  }

  async recover({ worker, things }: LostJob) {
    const going = stillGoing(worker);
    // Its applications hang on a pipe to it. So with it, they are gone, and nothing more can come of it.
    return going === null
      ? { removed: things.flatMap(({ id }) => (id === null ? [] : [id])), left: [], settled: true }
      : { removed: [], left: [{ id: "its worker", why: going }], settled: false };
  }
}
