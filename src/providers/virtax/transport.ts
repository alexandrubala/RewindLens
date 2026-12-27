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
  onReceiveStatus(status: { code: number; details: string; metadata: unknown }): void;
}
/** As much of `@grpc/grpc-js` as is used, all of it documented there. It is the SDK's own copy, since a call has to be of one library. */
interface Grpc {
  readonly status: { readonly DEADLINE_EXCEEDED: number };
  readonly Metadata: new () => unknown;
  readonly InterceptingCall: new (next: unknown, requester: object) => unknown;
}

const until = new AsyncLocalStorage<number>();

let wire: Pick<Wire, "apiPort" | "dialWith"> | undefined;

/**
 * Lets the SDK talk plain text to no address but those that `allowed` says yes to. It asks the first control node who leads, and
 * then sends the key to whatever address that one names, so looking at `VIRTAX_API` alone is not enough.
 */
export function dialOnly(allowed: (address: string) => boolean): void {
  if (wire === undefined) throw new Error("the SDK does not say which addresses it calls");
  wire.dialWith({ resolve: async (name) => (await lookup(name, { all: true })).map(({ address }) => address).filter(allowed), port: wire.apiPort });
}

export const DEADLINES: { readonly enforced: boolean; readonly why: string | null } = await install();

async function install(): Promise<typeof DEADLINES> {
  if (sdkVersion !== READ_IN) return { enforced: false, why: `the installed SDK is ${sdkVersion}, and its deadlines were only tried with ${READ_IN}` };
  try {
    const sdk = import.meta.resolve("virtax");
    const { watchWith, dialWith, apiPort } = (await import(new URL("./internal/wire.js", sdk).href)) as Partial<Wire>;
    if (typeof watchWith !== "function" || typeof dialWith !== "function" || typeof apiPort !== "number") throw new Error("it has no watchWith or no dialWith");
    wire = { dialWith, apiPort };
    const heldBack = holdingBack(createRequire(sdk)("@grpc/grpc-js") as Grpc);
    watchWith({
      opening() {
        const at = until.getStore();
        return at === undefined ? {} : { deadline: new Date(at), interceptors: [heldBack(at)] };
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

/** Every call that `work` begins, and that those begin, has to be answered by `at`, in milliseconds since 1970. */
export function answeredBy<Result>(at: number, work: () => Promise<Result>): Promise<Result> {
  return until.run(Math.min(at, until.getStore() ?? Infinity), work);
}
