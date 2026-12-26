import { sha256 } from "../core/canonical.ts";
import { UsageError } from "../core/usage-error.ts";

export const DEFAULT_IMAGE = "docker.io/library/node:22-alpine";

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
  const api = env["VIRTAX_API"]!;
  return { api, apiKey: env["VIRTAX_API_KEY"]!, apiSha256: sha256(api) };
}
