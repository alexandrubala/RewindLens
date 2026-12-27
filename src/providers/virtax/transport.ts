import { AsyncLocalStorage } from "node:async_hooks";
import { lookup } from "node:dns/promises";
import { createRequire } from "node:module";
import { sdkVersion } from "virtax";

/**
 * The only place that knows the SDK from the inside, and only this much of it.
 *
 * `virtax` 0.1.21 takes no deadline for a single call: `machine.create`, `disk.copy`, `machine.get` and most others wait for as
 * long as the cluster keeps them waiting, and so do they in 0.1.22 and 0.1.23. But it asks one function for the gRPC options of
 * every call that it begins (`watchWith` in `dist/internal/wire.js`: "Called as any call begins, quiet ones too; it refuses the
 * call by throwing, and may give options for it"). That function is not among what the package exports, so it can go away with any
 * release. Hence the version it was read in is written down here, its shape is looked at before it is used, and nothing in
 * `node_modules` is changed. Where it is not there, `DEADLINES.enforced` is false and no real cluster is opened. `dialWith` is
 * taken from the same file, to keep plain text away from addresses that nobody allowed.
 *
 * The deadline is gRPC's own: the call ends here, and the server is told. It does not undo what the cluster has done by then.
 */
const READ_IN = "0.1.21";

/** What the failure of a call says that was held back, since its time was up before it could be sent. So nothing was asked for. */
export const NEVER_SENT = "the time for this call was up before it was sent";
/** What the failure of a call says that this side ended itself, because nobody wants the answer any more. */
export const CALLED_OFF = "nobody waits for this answer any more";

interface CallOptions {
  deadline?: Date;
  interceptors?: unknown[];
}
interface Wire {
  readonly apiPort: number;
  /** Says which addresses the names of control nodes stand for, where the SDK talks plain text. */
  dialWith(dialer: { resolve(name: string): Promise<string[]>; port: number }): void;
  watchWith(watcher: { opening(): CallOptions; started(): void; answered(): void; failed(): void }): void;
}
interface Listener {
  onReceiveMessage(message: unknown): void;
  onReceiveStatus(status: { code: number; details: string; metadata: unknown }): void;
}
/** As much of `@grpc/grpc-js` as is used, all of it documented there. It is the SDK's own copy, since a call has to be of one library. */
interface Grpc {
  readonly status: { readonly DEADLINE_EXCEEDED: number; readonly CANCELLED: number };
  readonly Metadata: new () => unknown;
  readonly InterceptingCall: new (next: unknown, requester: object) => { cancelWithStatus(status: number, details: string): void };
}

const until = new AsyncLocalStorage<number>();
/** Ends the calls that begin here when it is aborted, at the server too. */
const calledOff = new AsyncLocalStorage<AbortSignal>();
/** How far what is sent on the calls that begin here has got. */
const sending = new AsyncLocalStorage<Sent>();
/** Whether a call that nobody gave a deadline is refused. */
let boundedOnly = false;
/** How many more messages the calls that begin here may be sent, and whether there was one too many. */
const room = new AsyncLocalStorage<{ left: number; exceeded: boolean }>();

let wire: Pick<Wire, "apiPort" | "dialWith"> | undefined;

/**
 * Lets the SDK talk plain text to no address but those that `allowed` says yes to. It asks the first control node who leads, and
 * then sends the key to whatever address that one names, so looking at `VIRTAX_API` alone is not enough.
 */
export function dialOnly(allowed: (address: string) => boolean): void {
  if (wire === undefined) throw new Error("the SDK does not say which addresses it calls");
  wire.dialWith({ resolve: async (name) => (await lookup(name, { all: true })).map(({ address }) => address).filter(allowed), port: wire.apiPort });
}

/**
 * From now on, no call without a deadline leaves this process. The SDK asks for the options of every call that it begins and
 * lets that question refuse it, so this also holds for one that somebody writes later and forgets to put through `Calls`.
 */
export function refuseUnbounded(): void {
  if (!DEADLINES.enforced) throw new Error(`calls without a deadline cannot be refused: ${DEADLINES.why}`);
  boundedOnly = true;
}

export const DEADLINES: { readonly enforced: boolean; readonly why: string | null } = await install();

async function install(): Promise<typeof DEADLINES> {
  if (sdkVersion !== READ_IN) return { enforced: false, why: `the installed SDK is ${sdkVersion}, and its deadlines were only tried with ${READ_IN}` };
  try {
    const sdk = import.meta.resolve("virtax");
    const { watchWith, dialWith, apiPort } = (await import(new URL("./internal/wire.js", sdk).href)) as Partial<Wire>;
    if (typeof watchWith !== "function" || typeof dialWith !== "function" || typeof apiPort !== "number") throw new Error("it has no watchWith or no dialWith");
    wire = { dialWith, apiPort };
    const grpc = createRequire(sdk)("@grpc/grpc-js") as Grpc;
    const [heldBack, counted, ended, followed] = [holdingBack(grpc), counting(grpc), ending(grpc), following(grpc)];
    watchWith({
      opening() {
        const [at, limit, off, sent] = [until.getStore(), room.getStore(), calledOff.getStore(), sending.getStore()];
        if (at === undefined && boundedOnly) throw new Error("a call to the cluster was begun without a time limit, so it was not sent");
        return {
          ...(at === undefined ? {} : { deadline: new Date(at) }),
          interceptors: [...(at === undefined ? [] : [heldBack(at)]), ...(limit === undefined ? [] : [counted(limit)]), ...(off === undefined ? [] : [ended(off)]), ...(sent === undefined ? [] : [followed(sent)])],
        };
      },
      started() {},
      answered() {},
      failed() {},
    });
    return { enforced: true, why: null };
  } catch (error) {
    return { enforced: false, why: `the SDK does not take a deadline for its calls: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * The SDK waits for a connection before it sends, and by then the deadline can be over. gRPC would send such a call all the same
 * and end it at once, so a machine could be asked for that nobody waits for. This ends it without sending it.
 */
function holdingBack({ InterceptingCall, Metadata, status }: Grpc) {
  return (at: number) => (options: unknown, next: (options: unknown) => unknown) => {
    let sent = false;
    return new InterceptingCall(next(options), {
      start(metadata: unknown, listener: Listener, go: (metadata: unknown, listener: Listener) => void) {
        if (Date.now() < at) {
          sent = true;
          go(metadata, listener);
        } else listener.onReceiveStatus({ code: status.DEADLINE_EXCEEDED, details: NEVER_SENT, metadata: new Metadata() });
      },
      sendMessage: (message: unknown, go: (message: unknown) => void) => void (sent && go(message)),
      halfClose: (go: () => void) => void (sent && go()),
      cancel: (go: () => void) => void (sent && go()),
    });
  };
}

/** Ends a call from this side as soon as it is sent one message more than there is room for. That one is the last to reach the SDK. */
function counting({ InterceptingCall, status }: Grpc) {
  return (limit: { left: number; exceeded: boolean }) => (options: unknown, next: (options: unknown) => unknown) => {
    const call = new InterceptingCall(next(options), {
      start(metadata: unknown, _: Listener, go: (metadata: unknown, listener: object) => void) {
        go(metadata, {
          onReceiveMessage(message: unknown, pass: (message: unknown) => void) {
            if (limit.left-- <= 0 && !limit.exceeded) {
              limit.exceeded = true;
              call.cancelWithStatus(status.CANCELLED, "more was sent than there is room for");
            }
            // Passed on in any case: gRPC keeps the end of the call back for as long as a message is being looked at.
            pass(message);
          },
        });
      },
    });
    return call;
  };
}

/** Ends a call from this side when the signal says so. The server is told, and what it still sends is not read. */
function ending({ InterceptingCall, Metadata, status }: Grpc) {
  return (off: AbortSignal) => (options: unknown, next: (options: unknown) => unknown) => {
    let leave = () => {};
    let sent = false;
    const call = new InterceptingCall(next(options), {
      start(metadata: unknown, listener: Listener, go: (metadata: unknown, listener: object) => void) {
        if (off.aborted) return listener.onReceiveStatus({ code: status.CANCELLED, details: CALLED_OFF, metadata: new Metadata() });
        leave = () => call.cancelWithStatus(status.CANCELLED, CALLED_OFF);
        off.addEventListener("abort", leave, { once: true });
        sent = true;
        go(metadata, {
          onReceiveStatus(ended: unknown, pass: (ended: unknown) => void) {
            off.removeEventListener("abort", leave);
            pass(ended);
          },
        });
      },
      sendMessage: (message: unknown, go: (message: unknown) => void) => void (sent && go(message)),
      halfClose: (go: () => void) => void (sent && go()),
    });
    return call;
  };
}

/** What became of the messages that this side sends on one call. */
export interface Sent {
  /** All of them have left, and so has the word that there are no more, before the other side ended the call. */
  whole: boolean;
  over: boolean;
}

/**
 * Sees whether everything was sent. gRPC takes the next message only when the one before has left, and the end only after the
 * last. So an end that comes through here while the call goes on says that nothing before it was dropped.
 */
export function following({ InterceptingCall }: Pick<Grpc, "InterceptingCall">) {
  return (sent: Sent) => (options: unknown, next: (options: unknown) => unknown) =>
    new InterceptingCall(next(options), {
      start(metadata: unknown, _: Listener, go: (metadata: unknown, listener: object) => void) {
        go(metadata, {
          onReceiveStatus(status: unknown, pass: (status: unknown) => void) {
            sent.over = true;
            pass(status);
          },
        });
      },
      halfClose(go: () => void) {
        if (!sent.over) sent.whole = true;
        go();
      },
      cancel(go: () => void) {
        sent.over = true;
        go();
      },
    });
}

/** What `work` gives, or null when the cluster sent more than this many messages for it. For answers that the SDK gathers whole. */
export async function atMost<Result>(messages: number, work: () => Promise<Result>): Promise<Result | null> {
  if (!DEADLINES.enforced) throw new Error(`how much the cluster sends cannot be limited: ${DEADLINES.why}`);
  const limit = { left: messages, exceeded: false };
  try {
    const result = await room.run(limit, work);
    return limit.exceeded ? null : result;
  } catch (error) {
    if (limit.exceeded) return null;
    throw error;
  }
}

/** Every call that `work` begins, and that those begin, has to be answered by `at`, in milliseconds since 1970. */
export function answeredBy<Result>(at: number, work: () => Promise<Result>): Promise<Result> {
  return until.run(Math.min(at, until.getStore() ?? Infinity), work);
}

/**
 * Every call that `work` begins ends as soon as `signal` is aborted. Only for calls that change nothing: one that makes or removes
 * something may be done all the same, and then nobody would hear of it.
 */
export function endedBy<Result>(signal: AbortSignal | undefined, work: () => Promise<Result>): Promise<Result> {
  return signal === undefined ? work() : calledOff.run(signal, work);
}

/** Follows what is sent on the one call that `work` begins. The SDK says of a message that it dropped what it says of one that it sent. */
export function followed<Result>(work: () => Promise<Result>): { readonly sent: Readonly<Sent>; readonly result: Promise<Result> } {
  if (!DEADLINES.enforced) throw new Error(`whether what is sent arrives cannot be known: ${DEADLINES.why}`);
  const sent = { whole: false, over: false };
  return { sent, result: sending.run(sent, work) };
}
