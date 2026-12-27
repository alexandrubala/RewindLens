import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { sha256 } from "../core/canonical.ts";
import { UsageError } from "../core/usage-error.ts";

/** The Official Image `node:22-alpine` with Node 22.24.0, the one that guest/postgres is built from. By its digest, since a tag can be moved. */
export const DEFAULT_IMAGE = "public.ecr.aws/docker/library/node@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400";

/**
 * How the key gets to the cluster. `tls`: the SDK checks the server's certificate against the roots that this computer trusts.
 * The other two are plain text, for whoever says so: `loopback` never leaves this computer, and `private` stays in a network
 * of private addresses, where everybody who can listen can read the key.
 */
export type Transport = "tls" | "loopback" | "private";

export interface Settings {
  readonly api: string;
  readonly transport: Transport;
  /** Goes to the SDK and to the redaction, and nowhere else. */
  readonly apiKey: string;
  /** Tells two clusters apart in evidence without writing down an address. */
  readonly apiSha256: string;
}

export const apiSha256Of = (api: string): string => sha256(api.trim());

/** Reads the environment alone: no file, no default and no `vx` session is ever used instead. */
export function settingsFrom(env: Readonly<Record<string, string | undefined>>): Settings {
  const missing = ["VIRTAX_API", "VIRTAX_API_KEY"].filter((name) => !env[name]?.trim());
  if (missing.length > 0) throw new UsageError(`set ${missing.join(" and ")} in the environment first. README.md says how.`);
  // Without what a copied line or a file brings along. A key that is broken in the middle is no key.
  const [api, apiKey] = [env["VIRTAX_API"]!.trim(), env["VIRTAX_API_KEY"]!.trim()];
  const odd = [["VIRTAX_API", api], ["VIRTAX_API_KEY", apiKey]].filter(([, value]) => /[\s\p{Cc}]/u.test(value!)).map(([name]) => name);
  if (odd.length > 0) throw new UsageError(`${odd.join(" and ")} must have no space and no line break inside`);
  return { api, apiKey, transport: transportOf(api, env), apiSha256: apiSha256Of(api) };
}

const PLAIN = ["loopback", "private"] as const;

/** Encrypted, or one of two exceptions that have to be asked for by name. What cannot be told apart from the open internet is refused. */
function transportOf(api: string, env: Readonly<Record<string, string | undefined>>): Transport {
  const given = env["VIRTAX_PLAINTEXT"]?.trim();
  if (/^https:\/\//i.test(api)) {
    if (given) throw new UsageError("VIRTAX_PLAINTEXT does nothing for an address with https://. Unset it");
    if (env["NODE_TLS_REJECT_UNAUTHORIZED"] === "0") throw new UsageError("NODE_TLS_REJECT_UNAUTHORIZED=0 would send the key to whoever answers. Unset it, and let this computer trust the authority of the cluster's certificate instead");
    return "tls";
  }
  if (!given) {
    throw new UsageError(
      "VIRTAX_API has no https://, so the key and everything else would go there as plain text. Give https:// and a name, or say which exception this is:\n" +
        "  VIRTAX_PLAINTEXT=loopback  the address is this computer's own, as on the server itself or at the near end of an SSH tunnel\n" +
        "  VIRTAX_PLAINTEXT=private   it is in a private network, and everybody who can listen there may have the key",
    );
  }
  const plain = PLAIN.find((each) => each === given);
  if (plain === undefined) throw new UsageError(`VIRTAX_PLAINTEXT takes ${PLAIN.join(" or ")}`);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(api)) throw new UsageError("VIRTAX_API takes https:// and a name, or a bare address, and no other kind of address");
  // gRPC would hand the key to the proxy, and that is somebody else than the cluster.
  const proxy = ["grpc_proxy", "https_proxy", "http_proxy"].find((name) => env[name]?.trim());
  if (proxy !== undefined) throw new UsageError(`${proxy} is set, and a proxy would read the key. For this command: env -u ${proxy} node src/cli.ts ...`);
  // A name is looked at when it is resolved, each time that it is.
  if (isIP(api) !== 0 && !mayBePlain(plain, api)) throw new UsageError(refusalOf(plain));
  return plain;
}

export const refusalOf = (transport: Exclude<Transport, "tls">): string =>
  transport === "loopback"
    ? "VIRTAX_PLAINTEXT=loopback is for an address of this computer, and VIRTAX_API is not one. Nothing was sent there"
    : "VIRTAX_PLAINTEXT=private is for private addresses, and VIRTAX_API is not one. Nothing was sent there. Use https://, or a tunnel and VIRTAX_PLAINTEXT=loopback";

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

/** What is not routed on the internet: RFC 1918, RFC 6598 as tailnets use it, link-local, and unique local addresses. */
const PRIVATE = new BlockList();
for (const [net, prefix] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10], ["169.254.0.0", 16]] as const) PRIVATE.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [["fc00::", 7], ["fe80::", 10]] as const) PRIVATE.addSubnet(net, prefix, "ipv6");

/** Whether plain text may go to this address. Asked for every one that the SDK is about to call, also for a leader it is led to. */
export function mayBePlain(transport: Exclude<Transport, "tls">, address: string): boolean {
  const plain = address.replace(/%.*$/, "").replace(/^::ffff:(?=\d+\.)/i, "");
  const family = isIP(plain);
  if (family === 0) return false;
  const within = (list: BlockList) => list.check(plain, family === 4 ? "ipv4" : "ipv6");
  // What this computer sends to an address of its own does not leave it.
  const own = Object.values(networkInterfaces()).flat().some((each) => each?.address.replace(/%.*$/, "") === plain);
  return within(LOOPBACK) || own || (transport === "private" && within(PRIVATE));
}

/** Said before anything is sent. */
export const warningOf = (transport: Transport): string | null =>
  transport === "tls" ? null : `NOT ENCRYPTED  the key and everything else go to VIRTAX_API as plain text, since VIRTAX_PLAINTEXT=${transport} says that ${transport === "loopback" ? "it is this computer" : "everybody in that private network may read it"}`;
