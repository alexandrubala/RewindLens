import { connect, sdkVersion, type Client } from "virtax";
import { messageOf } from "../providers/virtax/virtax-run.ts";
import type { Settings } from "./settings.ts";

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

/** Asks the cluster for its build, so that whether this is live rests on an answer and not on a setting. */
export async function identify(client: Client, apiSha256: string): Promise<Connection> {
  const { build } = await client.cluster.version();
  return { client, apiSha256, build, live: build !== "" && build !== VENDOR_FAKE_BUILD };
}

/** Connects to a real cluster, or fails. */
export async function openCluster({ api, apiKey, apiSha256 }: Settings): Promise<Connection> {
  const client = await connect({ endpoint: api, apiKey });
  try {
    const connection = await identify(client, apiSha256);
    if (connection.live) return connection;
    throw new Error(`what answers at VIRTAX_API is no cluster: its build is ${JSON.stringify(connection.build)}, as the vendor's test fake says`);
  } catch (error) {
    await client.close();
    throw new Error(`no live run: ${messageOf(error)}`);
  }
}
