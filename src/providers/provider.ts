import type { FileSet, Manifest } from "../core/manifest.ts";

export interface ProviderInfo {
  readonly kind: "mock" | "virtax";
  /** Shown to people wherever results appear. */
  readonly label: string;
  /** True only when machines are real microVMs on a real cluster. */
  readonly live: boolean;
  /**
   * Whether a point has been shown to hold memory and running processes, and not files alone. Never true because a
   * client is configured or a cluster answers: on Virtax it takes a passed live smoke test, checked for that cluster.
   */
  readonly capturesMemory: boolean;
}

export interface Machine {
  readonly id: string;
  readonly name: string;
}

export interface Point {
  readonly id: string;
  readonly name: string;
  readonly of: string;
}

export interface ExecRequest {
  readonly command: readonly string[];
  readonly input?: string;
  readonly timeoutMs: number;
}

export interface ExecResult {
  /** Null when the command was ended by a signal, a timeout included. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Its time was up, and then a signal ended it. Never guessed from a code. */
  readonly timedOut: boolean;
  /** Which signal ended it, where that is known. */
  readonly signal?: string | null;
  /** It wrote more than this many bytes, and nobody listens to it any more. What it wrote up to then is here, and is no answer. */
  readonly tooMuchOutput?: number;
}

/** Why nothing can be concluded from what a command wrote, or null when it ended by itself with 0. */
export function problemOf({ code, timedOut, signal, tooMuchOutput }: ExecResult, timeoutMs: number): string | null {
  if (timedOut) return `gave no answer within ${timeoutMs} ms`;
  if (tooMuchOutput !== undefined) return `wrote more than ${tooMuchOutput} bytes`;
  if (code === null) return `ended with a signal${signal === undefined || signal === null ? "" : ` (${signal})`}`;
  return code === 0 ? null : `ended with code ${code}`;
}

export interface CleanupReceipt {
  readonly removed: string[];
  /** What could not be removed, and why. Never empty silently: a leak has to be visible. */
  readonly left: { readonly id: string; readonly why: string }[];
}

/**
 * What RewindLens needs of a place that runs machines. Paths are relative to the machine's workspace, which is also the
 * directory commands run in. Every method rejects on an infrastructure failure; a command that merely exits non-zero,
 * or runs out of time, is an ordinary `ExecResult`.
 */
export interface ForkProvider {
  readonly info: ProviderInfo;
  /** Makes the source machine with these files in its workspace. */
  provision(name: string, files: FileSet): Promise<Machine>;
  /** Freezes the machine as it is now. The point never changes afterwards. */
  capture(machine: Machine, name: string): Promise<Point>;
  /** Starts an independent machine that carries on from the point. */
  fork(point: Point, name: string): Promise<Machine>;
  write(machine: Machine, files: FileSet): Promise<void>;
  exec(machine: Machine, request: ExecRequest): Promise<ExecResult>;
  /** Reads the workspace back from outside the command that ran in it. */
  evidence(machine: Machine): Promise<Manifest>;
  /**
   * Removes the machine that was forked under this name and what was made for it, also when making it failed halfway. The
   * source, the points and every other branch stay. Does not reject: what is still there is in the receipt.
   */
  release(name: string): Promise<CleanupReceipt>;
  /** Removes everything this provider made, and nothing else. Safe to call twice. */
  cleanup(): Promise<CleanupReceipt>;
}
