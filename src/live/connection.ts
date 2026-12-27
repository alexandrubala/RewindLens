import { lookup } from "node:dns/promises";
import { connect, sdkVersion, type Client } from "virtax";
import { Calls } from "../providers/virtax/calls.ts";
import { DEADLINES, dialOnly, refuseUnbounded } from "../providers/virtax/transport.ts";
import { messageOf } from "../providers/virtax/virtax-run.ts";
import { mayBePlain, refusalOf, type Settings } from "./settings.ts";

export { sdkVersion };

/** What the vendor's in-memory control plane, `virtax/testing`, gives as its build. */
const VENDOR_FAKE_BUILD = "fake";

/** A cluster that has answered. A client alone is no sign of one: `connect` succeeds with nothing at the other end. */
export interface Connection {
  readonly client: Client;
  readonly apiSha256: string;
  readonly build: string;
  readonly live: boolean;
}

/** Longest wait for a connection, and then for the first answer. The SDK takes 10 s to say that nobody is there. */
const OPEN_MS = 30_000;
const opening = (callMs: number) => new Calls({ callMs, retryMs: 0 });

/** Asks the cluster for its build, so that whether this is live rests on an answer and not on a setting. */
export async function identify(client: Client, apiSha256: string, openMs = OPEN_MS): Promise<Connection> {
  const { build } = await opening(openMs).read("cluster.version", () => client.cluster.version());
  return { client, apiSha256, build, live: build !== "" && build !== VENDOR_FAKE_BUILD };
}

/** Connects to a real cluster, or fails. Without deadlines that hold, a call that is never answered would hold on to machines. */
export async function openCluster({ api, apiKey, apiSha256, transport }: Settings): Promise<Connection> {
  if (!DEADLINES.enforced) throw new Error(`no live run: ${DEADLINES.why}`);
  refuseUnbounded();
  if (transport !== "tls") {
    dialOnly((address) => mayBePlain(transport, address));
    // The SDK would only say that the name has no address.
    const found = await lookup(api, { all: true }).catch(() => []);
    if (found.length > 0 && !found.some(({ address }) => mayBePlain(transport, address))) throw new Error(`no live run: ${refusalOf(transport)}`);
  }
  const client = await opening(OPEN_MS).once("connect", () => connect({ endpoint: api, apiKey }), (late) => void late.then((client) => client.close(), () => {}));
  try {
    const connection = await identify(client, apiSha256);
    if (connection.live) return connection;
    throw new Error(`what answers at VIRTAX_API is no cluster: its build is ${JSON.stringify(connection.build)}, as the vendor's test fake says`);
  } catch (error) {
    await client.close();
    throw new Error(`no live run: ${messageOf(error)}`);
  }
}
