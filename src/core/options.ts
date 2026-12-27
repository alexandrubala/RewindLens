import { parseArgs } from "node:util";
import { UsageError } from "./usage-error.ts";

const OPTIONS = {
  provider: { type: "string" },
  proof: { type: "string" },
  incident: { type: "string" },
  trace: { type: "string" },
  seed: { type: "string" },
  exact: { type: "boolean" },
  confirmations: { type: "string" },
  budget: { type: "string" },
  pairs: { type: "string" },
  workload: { type: "string" },
  boot: { type: "string" },
  pin: { type: "boolean" },
  "compare-disk": { type: "boolean" },
  time: { type: "string" },
  parallel: { type: "string" },
  timeout: { type: "string" },
  wait: { type: "string" },
  image: { type: "string" },
  candidates: { type: "string" },
  reviewed: { type: "string" },
  confirm: { type: "string" },
  "not-made": { type: "string" },
  adopt: { type: "string" },
  "from-copy": { type: "boolean" },
  "hand-over": { type: "string" },
  "take-over": { type: "string" },
  key: { type: "string" },
  trust: { type: "string" },
  every: { type: "string" },
  times: { type: "string" },
  most: { type: "string" },
  remove: { type: "boolean" },
  token: { type: "string" },
  out: { type: "string" },
  credits: { type: "string" },
  once: { type: "boolean" },
  "own-data": { type: "boolean" },
  "own-image": { type: "boolean" },
  cpus: { type: "string" },
  memory: { type: "string" },
  live: { type: "boolean" },
  "raw-log": { type: "boolean" },
  json: { type: "boolean" },
} as const;

export type Option = keyof typeof OPTIONS;
export const ALL_OPTIONS = Object.keys(OPTIONS) as readonly Option[];

const SIZE = ["cpus", "memory"] as const;
const CLUSTER = ["provider", "proof", "trust", "image", "own-image", "wait", "own-data", ...SIZE] as const;
const RECORDED = ["incident", "trace", "seed", "time"] as const;

const DEFAULTS = { provider: "mock", time: "600000", exact: false, "own-data": false, "own-image": false, pin: false, "compare-disk": false, live: false, "raw-log": false, json: false };

/** What each command takes. An option that would have no effect is refused, or somebody relies on a limit that is not there. */
const TAKES = {
  diagnose: [...RECORDED, "exact", "confirmations", "budget", ...CLUSTER, "parallel", "timeout", "raw-log", "json"],
  reproduce: [...RECORDED, ...CLUSTER, "timeout", "raw-log", "json"],
  benchmark: [...RECORDED, "pairs", "boot", "pin", "compare-disk", "workload", ...CLUSTER, "parallel", "timeout", "raw-log", "json"],
  run: ["candidates", "time", ...CLUSTER, "parallel", "timeout", "raw-log", "json"],
  verify: ["parallel", "candidates", "timeout"],
  view: [],
  publish: ["reviewed"],
  smoke: ["live", "image", "own-image", "wait", ...SIZE, "timeout", "raw-log", "json"],
  leftovers: ["provider"],
  recover: ["confirm", "not-made", "adopt", "from-copy", "hand-over", "take-over", "key", "trust"],
  reconcile: ["every", "times"],
  reap: ["every", "times", "most", "remove"],
  keygen: [],
  attest: ["key", "out", "once"],
  "scan-image": [],
  stored: [],
  service: ["token", "out", "credits", "incident", "time", "parallel", "not-made", "json"],
} as const satisfies Record<string, readonly Option[]>;

export type Command = keyof typeof TAKES;

export const isCommand = (name: string): name is Command => Object.hasOwn(TAKES, name);

const listed = (names: readonly string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** Refuses each option that was given and is not among `taken`, and says where it belongs. */
export function onlyThese(values: Partial<Record<Option, unknown>>, taken: readonly Option[], what: string): void {
  const odd = (Object.keys(OPTIONS) as Option[]).find((option) => values[option] !== undefined && !taken.includes(option));
  if (odd === undefined) return;
  const owners = (Object.keys(TAKES) as Command[]).filter((command) => (TAKES[command] as readonly Option[]).includes(odd));
  const hint = odd === "live" ? `. For ${what}, give --provider virtax and --proof` : "";
  throw new UsageError(`--${odd} belongs to ${listed(owners)}, and does nothing for ${what}${hint}`);
}

/** `given` is what stands on the command line, and `values` has what is taken where nothing does. */
export function parseOptions(command: Command, args: string[]) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: OPTIONS });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  onlyThese(parsed.values, TAKES[command], command);
  if (parsed.positionals.length > 0 && !["verify", "view", "publish", "recover", "keygen", "attest", "scan-image", "service"].includes(command)) throw new UsageError(`${command} takes options alone, and not ${parsed.positionals[0]}`);
  const { values: given, positionals } = parsed;
  return { given, values: { ...DEFAULTS, ...given }, positionals };
}

export type Values = ReturnType<typeof parseOptions>["values"];
export type Given = ReturnType<typeof parseOptions>["given"];
