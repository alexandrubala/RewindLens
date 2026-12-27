// SIMULATED. The vendor's in-memory control plane (`virtax/testing`) behind a server that loses answers, as a broken network
// or a control node that dies does. The calls go over real gRPC on this computer, so a deadline or a cancelled call is a real
// one. What a real cluster does with a call that was cancelled, nothing here can tell.
import { createRequire } from "node:module";
import type { TestContext } from "node:test";
import { connect, type Client } from "virtax";
import { control, type Control, type ControlOptions } from "virtax/testing";

export interface Fault {
  /**
   * `unheard`: the call arrives and nothing is done about it, ever. `unanswered`: it is done, and the answer is lost.
   * `late`: it is done only after `ms`, when its caller may be gone, and the answer is lost. `slow`: that too, and it is answered.
   * `no-route`: the NOT_FOUND of something in between, which knows nothing of machines. `empty`: a list with nothing in it.
   */
  readonly how: "unheard" | "unanswered" | "late" | "slow" | "no-route" | "empty";
  readonly ms?: number;
  /** Which of the calls, by what is asked. All of them, unless given. */
  readonly only?: (request: any) => boolean;
  /** How many calls, before the others are answered as usual. */
  readonly times?: number;
}

export interface FaultyCluster {
  readonly client: Client;
  readonly fake: Control;
  /** By service and method, such as `Machine.Create`. They can be changed while a test runs. */
  readonly faults: Map<string, Fault>;
  /** The calls that arrived, that were done, and whose caller told the server that it gave up. */
  readonly calls: { readonly arrived: string[]; readonly done: string[]; readonly cancelled: string[] };
  /** Waits until the server has heard that a call was given up, which is a moment after its caller did. False after 5 s. */
  heardOf(name: string): Promise<boolean>;
}

type Handler = (call: any, callback?: (...answer: unknown[]) => void) => unknown;
/** The SDK's own copy, so that this is the server that `virtax/testing` starts. Nothing in it stays changed. */
const { Server } = createRequire(import.meta.resolve("virtax"))("@grpc/grpc-js") as { Server: { prototype: { addService(definition: object, implementation: Record<string, Handler>): void } } };

export async function faultyCluster(t: TestContext, options: Pick<ControlOptions, "exec" | "handlers"> = {}): Promise<FaultyCluster> {
  const faults = new Map<string, Fault>();
  const used = new Map<Fault, number>();
  const calls = { arrived: [] as string[], done: [] as string[], cancelled: [] as string[] };
  const waiting = new Set<NodeJS.Timeout>();
  const wrapped = (name: string, handler: Handler): Handler => (call, callback) => {
    calls.arrived.push(name);
    call.on("cancelled", () => calls.cancelled.push(name));
    const fault = faults.get(name);
    const count = fault === undefined ? 0 : (used.get(fault) ?? 0);
    const act = (answer: typeof callback) => {
      calls.done.push(name);
      return handler(call, answer);
    };
    if (fault === undefined || fault.only?.(call.request) === false || count >= (fault.times ?? Infinity)) return act(callback);
    used.set(fault, count + 1);
    if (fault.how === "unanswered") return act(() => {});
    if (fault.how === "empty") return act((error, _answer, ...rest) => callback!(error, {}, ...rest));
    if (fault.how === "no-route") return callback!({ code: 5, details: "there is nothing at this path" });
    if (fault.how === "late" || fault.how === "slow") {
      const timer = setTimeout(() => (waiting.delete(timer), act(fault.how === "slow" ? callback : () => {})), fault.ms ?? 0);
      waiting.add(timer);
    }
    return undefined;
  };

  const { prototype } = Server;
  const original = prototype.addService;
  prototype.addService = function (definition, implementation) {
    const service = /\.(\w+)\/\w+$/.exec((Object.values(definition)[0] as { path: string }).path)![1]!;
    original.call(this, definition, Object.fromEntries(Object.entries(implementation).map(([method, handler]) => [method, wrapped(`${service}.${method}`, handler)])));
  };
  const fake = await control(options).finally(() => (prototype.addService = original));
  const client = await connect({ endpoint: "api.virtax.example", apiKey: "not-a-key" });
  t.after(async () => {
    for (const timer of waiting) clearTimeout(timer);
    await client.close();
    await fake.close();
  });
  const heardOf = async (name: string) => {
    for (const until = Date.now() + 5000; Date.now() < until; await new Promise((later) => setTimeout(later, 10))) if (calls.cancelled.includes(name)) return true;
    return false;
  };
  return { client, fake, faults, calls, heardOf };
}
