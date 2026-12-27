import type { OciImage } from "virtax";
import type { Held } from "./inside.ts";

/**
 * Who says, of each thing that is about to get into a machine of a cluster, whether it may. A snapshot keeps all of it, and nothing
 * that is in one can be taken out again. Each of these throws, before the cluster is asked for what it is about, and none repeats a
 * value. `src/live/approved.ts` is the only one that this program has. A run on a cluster without one is refused.
 */
export interface Approval {
  image(reference: string): void;
  /** What the image sets for whatever starts from it, as the cluster tells it once it has fetched the image. */
  defaults(reference: string, defaults: Pick<OciImage["defaults"], "env">): void;
  /** What a machine is started with. */
  machine(command: readonly string[]): void;
  /** What a machine, a point or a disk is to be called. The kernel of a machine takes that for its own name, and so a snapshot has it too. */
  name(name: string): void;
  /**
   * What is run in one, with all that it reads. `held` is what the run itself keeps of that very machine, or null where it keeps
   * nothing. It is no argument of whoever wants something run: what they say about a machine is compared with it.
   */
  command(command: readonly string[], input: string, held: Held | null): void;
  /** A file that is written into one. */
  file(path: string, bytes: Uint8Array): void;
}
