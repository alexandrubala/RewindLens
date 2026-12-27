import { sha256 } from "../core/canonical.ts";
import { UsageError } from "../core/usage-error.ts";

/** The Official Image `node:22-alpine` with Node 22.24.0, the one that guest/postgres is built from. By its digest, since a tag can be moved. */
export const DEFAULT_IMAGE = "public.ecr.aws/docker/library/node@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400";

export interface Settings {
  readonly api: string;
  /** Goes to the SDK and to the redaction, and nowhere else. */
  readonly apiKey: string;
  /** Tells two clusters apart in evidence without writing down an address. */
  readonly apiSha256: string;
}

/** Reads the environment alone: no file, no default and no `vx` session is ever used instead. */
export function settingsFrom(env: Readonly<Record<string, string | undefined>>): Settings {
  const missing = ["VIRTAX_API", "VIRTAX_API_KEY"].filter((name) => !env[name]?.trim());
  if (missing.length > 0) throw new UsageError(`set ${missing.join(" and ")} in the environment first. README.md says how.`);
  // Without what a copied line or a file brings along. A key that is broken in the middle is no key.
  const [api, apiKey] = [env["VIRTAX_API"]!.trim(), env["VIRTAX_API_KEY"]!.trim()];
  const odd = [["VIRTAX_API", api], ["VIRTAX_API_KEY", apiKey]].filter(([, value]) => /[\s\p{Cc}]/u.test(value!)).map(([name]) => name);
  if (odd.length > 0) throw new UsageError(`${odd.join(" and ")} must have no space and no line break inside`);
  return { api, apiKey, apiSha256: sha256(api) };
}
