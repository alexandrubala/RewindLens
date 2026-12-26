import type { FileSet, Manifest } from "../core/manifest.ts";

export interface Check {
  readonly id: string;
  readonly pass: boolean;
  readonly expected: unknown;
  readonly actual: unknown;
}

export interface JudgeContext {
  /** Fresh for each command, so output left over from another one is not taken for this one's. */
  readonly nonce: string;
  /** The workspace the command has to have started from. */
  readonly baseline: Manifest;
}

/** One command inside a machine, and the judgement of its output, which happens on the host. */
export interface Step {
  readonly id: string;
  readonly title: string;
  readonly command: readonly string[];
  /** What the command reads. It enters the branch, so it must not give away what is expected. */
  input(nonce: string): string;
  /** Throws when the output cannot be trusted or read, which is not the same as a failed check. */
  judge(stdout: string, context: JudgeContext): Check[];
}

export interface Scenario extends Step {
  /** `defect` has to fail without a repair; `regression` has to pass without one. */
  readonly kind: "defect" | "regression";
}

/** A broken program, how to bring it to its incident, and an oracle that knows what right looks like. */
export interface Subject {
  readonly id: string;
  readonly synthetic: boolean;
  readonly files: FileSet;
  /** Directory prefixes a candidate may write to. */
  readonly editable: readonly string[];
  /** Directory prefixes that running the program may change. */
  readonly runtimeState: readonly string[];
  /** Brings the source machine to the moment of the incident, by running the broken program. */
  readonly incident: Step;
  readonly oracle: {
    readonly id: string;
    readonly sha256: string;
    /** Run in this order. One that changes the workspace has to come last. */
    readonly scenarios: readonly Scenario[];
  };
}
