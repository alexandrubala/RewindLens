import type { Client, OciMachine } from "virtax";
import type { ExecResult } from "../provider.ts";
import { answeredBy, followed } from "./transport.ts";

/** Of both outputs together. Everything that is asked of a machine here answers in a few KiB. */
export const MOST_OUTPUT_BYTES = 4 * 1024 * 1024;
/** From when the machine was to end the command by itself, until this side goes away without knowing whether it did. */
const WORD_MS = 5000;
/** This much after this side should have gone away, gRPC ends the call by itself. */
const GRACE_MS = 1000;

export interface GuestCommand {
  readonly user: string;
  readonly cwd?: string;
  readonly input?: string;
  /** From the moment the command is asked for, the way to the machine included. The machine takes whole seconds, so it ends the command up to one later. */
  readonly timeoutMs: number;
  /** Goes away from the command, and rejects with the signal's reason. */
  readonly signal?: AbortSignal | undefined;
  readonly mostBytes?: number;
  readonly wordMs?: number;
}

/**
 * Runs a command in a machine, for a limited time and with a limited output.
 *
 * The SDK's `exec` keeps all output in memory and answers 128 for whatever ended without an exit code, which is also a code that
 * a command can give. So this uses its `spawn`, which tells a code from a signal.
 *
 * Who ends the command is always the machine. The SDK can send it a signal only for as long as its input is open, and drops one
 * that comes later without a word (`sendQuietly` in 0.1.21), and every command here is given all its input at once. There are two
 * documented ways besides. It is given a time limit, and a command whose caller has gone is asked to end, and ended three seconds
 * later. The first tells how the command ended and the second does not.
 *
 * So a command counts as timed out when its time was up by the clock here, and the machine then said that a signal ended it. A
 * signal before that is not a timeout, and a code never is one. When nobody says how it ended, this rejects.
 *
 * It also rejects when a command ends with code 0 and its input was not sent to the end. Such a command has done something else than
 * it was asked for. The SDK does not say so: what it is given to send after the end of a command it drops, and calls it written.
 * That all of it was sent says nothing of how much the command read. Only its answer can, so those of this project repeat a number
 * that is in their input.
 */
export async function execInGuest(client: Client, machine: OciMachine, command: readonly string[], options: GuestCommand): Promise<ExecResult> {
  const { timeoutMs, signal, mostBytes = MOST_OUTPUT_BYTES, wordMs = WORD_MS } = options;
  signal?.throwIfAborted();
  const seconds = Math.ceil(timeoutMs / 1000);
  const call = new AbortController();
  const leave = () => call.abort();
  let timeIsUp = false;
  let tooMuch = false;
  let over = false;
  signal?.addEventListener("abort", leave, { once: true });
  const timers = [setTimeout(() => (timeIsUp = true), timeoutMs), setTimeout(leave, seconds * 1000 + wordMs)];

  let kept = 0;
  const collect = async (from: AsyncIterable<Uint8Array>): Promise<string> => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of from) {
      // Counted before it is kept, and once it is too much nothing more is.
      if (tooMuch || kept + chunk.byteLength > mostBytes) {
        tooMuch = true;
        leave();
        continue;
      }
      kept += chunk.byteLength;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  };

  try {
    const { sent, result } = followed(() => answeredBy(Date.now() + seconds * 1000 + wordMs + GRACE_MS, () => client.machine.spawn(machine, command, {
      user: options.user,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      timeout: seconds,
      signal: call.signal,
    })));
    const process = await result;
    const { input = "" } = options;
    let unsent: unknown;
    // Not waited for. A command that never reads its input would keep it from ever ending. What becomes of it is asked below.
    void process.write(input).then(() => process.end()).catch((error: unknown) => (unsent = error));
    const [stdout, stderr, how] = await Promise.all([collect(process.output), collect(process.errors), process.exit]);
    over = "code" in how;

    signal?.throwIfAborted();
    if (tooMuch) return { code: null, stdout, stderr, timedOut: false, signal: null, tooMuchOutput: mostBytes };
    if ("code" in how && how.code === 0 && input !== "" && (!sent.whole || unsent !== undefined)) {
      throw new Error(`it ended with code 0 before the ${Buffer.byteLength(input)} bytes of its input were sent, so it did not do what it was asked${unsent === undefined ? "" : `: ${messageOf(unsent)}`}`);
    }
    if ("code" in how) return { code: how.code, stdout, stderr, timedOut: false, signal: null };
    if ("taken" in how) throw new Error("somebody else took the command over");
    if (how.signal === "lost") throw new Error("the connection to it ended without a word of how it ended");
    return { code: null, stdout, stderr, timedOut: timeIsUp, signal: how.signal };
  } catch (error) {
    signal?.throwIfAborted();
    // Kept as it is where the SDK said it, for whoever sorts failures.
    if (!timeIsUp && (error as { failure?: unknown }).failure !== undefined) throw error;
    const late = timeIsUp ? `it gave no answer within ${timeoutMs} ms, and ` : "";
    throw new Error(`a command in machine ${machine.id} has no result: ${late}${messageOf(error)}${over ? "" : ". Whether it still runs is not known"}`, { cause: error });
  } finally {
    for (const timer of timers) clearTimeout(timer);
    signal?.removeEventListener("abort", leave);
    call.abort();
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
