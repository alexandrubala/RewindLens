// SIMULATED. Commands in a machine, played by hand over the vendor's protocol: what they write, when, and whether they end when
// they are told to. `virtax/testing` can only answer a command at once and whole.
import type { ControlOptions } from "virtax/testing";

export interface Command {
  output(text: string | Uint8Array): boolean;
  errors(text: string): void;
  /** With a code, or with the name of a signal. */
  exit(how: number | string): void;
  /** Breaks the connection without a word of how the command ended. */
  vanish(): void;
  readonly gone: () => boolean;
  /** Reads nothing of its input any more, so what is sent to it piles up on the way. */
  stopReading(): void;
  /** How much of its input it was given so far, and whether that was all of it. */
  readonly given: () => { readonly bytes: number; readonly ended: boolean };
  /** Resolves once more can be written. */
  drained(): Promise<void>;
  readonly command: readonly string[];
  /** In seconds, as the machine was told. */
  readonly timeout: number | undefined;
}
export interface Player {
  start(command: Command): void;
  /** When it has read its input to the end. */
  allRead?(command: Command): void;
  /** When the time is up that the machine was given for the command. Without it the command goes on. */
  timeIsUp?(command: Command): void;
}

/** For `faultyCluster` and `control`. Everything a command is told is written down in `told`. */
export function played(player: Player): { readonly options: Pick<ControlOptions, "handlers">; readonly told: string[] } {
  const told: string[] = [];
  const exec = (call: any) =>
    new Promise<void>((resolve) => {
      let over = false;
      const write = (message: object) => over || call.write(message);
      const end = () => {
        if (over) return;
        over = true;
        call.end();
      };
      call.sendMetadata?.(call.metadata.clone());
      let command: Command | undefined;
      const given = { bytes: 0, ended: false };
      call.on("data", (request: any) => {
        if (request.start) {
          command = {
            command: request.start.exec.command, timeout: request.start.exec.timeout,
            output: (text) => write({ output: Buffer.from(text as string) }),
            errors: (text) => void write({ errors: Buffer.from(text) }),
            exit: (how) => (write({ exited: typeof how === "number" ? { code: how } : { signal: how } }), end()),
            vanish: end,
            gone: () => over,
            stopReading: () => void call.pause(),
            given: () => ({ ...given }),
            drained: () => new Promise((later) => call.once("drain", later)),
          };
          const timer = setTimeout(() => player.timeIsUp?.(command!), request.start.exec.timeout * 1000);
          call.once("cancelled", () => clearTimeout(timer)).once("finish", () => clearTimeout(timer));
          return player.start(command);
        }
        const typed = request.typed ?? {};
        given.bytes += typed.bytes?.length ?? 0;
        if (typed.bytes) told.push(`input ${Buffer.from(typed.bytes).toString("utf8")}`);
        else if (typed.end) {
          given.ended = true;
          told.push("end");
          player.allRead?.(command!);
        }
        else if (typed.signal) told.push(`signal ${typed.signal.replace("SIGNAL_", "")}`);
      });
      call.on("cancelled", () => (told.push("caller gone"), (over = true), resolve()));
      call.on("finish", resolve);
    });
  return { options: { handlers: { "Inside.Exec": exec } as NonNullable<ControlOptions["handlers"]> }, told };
}
