import { adapterOf } from "../causal/adapter.ts";
import type { TraceEvent } from "../causal/trace.ts";
import { canonicalJson, digestOf, sha256 } from "../core/canonical.ts";
import { UsageError } from "../core/usage-error.ts";
import { incidentIds, incidentOf } from "../incidents/index.ts";
import { patched, readTrace, tracePath, type Incident } from "../incidents/incident.ts";
import type { Approval } from "../providers/virtax/approval.ts";
import { nameShown } from "../providers/virtax/as-asked.ts";
import { questionFor, type Held } from "../providers/virtax/inside.ts";
import type { Part } from "./capture-policy.ts";
import { imageKindOf } from "./images.ts";

export interface Read {
  readonly machines: Readonly<Record<"the counter of the smoke test" | "nothing but waiting, for a disk to be read" | "nothing but waiting, for the shop of `run`", string>>;
  readonly commands: Readonly<Record<
    "the probe of the smoke test" | "the look at the variables in a machine" | "the reader of a disk" | "a job for suspended tasks" | "a job for the shop on PostgreSQL" | "a step of the shop of `run`",
    string
  >>;
  readonly incidents: Readonly<Record<string, string>>;
  readonly steps: readonly string[];
  readonly files: readonly string[];
}

/**
 * All that may get into a machine of a cluster, by digests that were written down here once somebody had read what they are of. None
 * is worked out from what is there now: whoever changes a fixture, or puts real data into one, makes it unknown by that. A test
 * says which digest is due, and then the thing itself is to be read again before its digest is changed here.
 *
 * This is no search for what looks like a secret or a person. Such a search is made as well, and it cannot find a password that has
 * no form, or a name. That nothing but what stands here gets in is what keeps them out.
 */
export const READ: Read = {
  /** What a machine is started with, by `wordsOf`. Those of the incidents are in `incidents`. */
  machines: {
    "the counter of the smoke test": "8fe095910a60b6ff17f94426e82c1363c81b79eaf2ac72e2a640a35e17941af8",
    "nothing but waiting, for a disk to be read": "c9f291d3040bb8fdb235324775f9d884aaf7143f5edcda3a35a7b623ecedc019",
    "nothing but waiting, for the shop of `run`": "b6d1f2b79cf8c68ce276cba3cca6f637175933a18575d0e42561c2193769c58f",
  },
  commands: {
    "the probe of the smoke test": "2d2baaecb3641f79956a112938dbd8aeaf5120f855b1d262f0785a8e245fb2ae",
    "the look at the variables in a machine": "45d97d81308fc4377499131353400ad0ac2581dad92f8b2a4ea23e31eedcf152",
    "the reader of a disk": "44cbe2c9cd903e34c72b0ccd15054b8db6aa1a7eaea0b3fb296c4ca3cef49222",
    "a job for suspended tasks": "a21304980aaf2486f681b62a7755d6ebf2e407d0ac6f4d172be5a926708635d9",
    "a job for the shop on PostgreSQL": "15a3b8cd012a999e55bfde324d97a503ff966490f819551a3a84e81096d4dfeb",
    "a step of the shop of `run`": "6af457c914666c9b47377e3d00cd03a3cdd16b282afe40408a140c97da13c225",
  },
  /** `liveOf`: the command with the application in it, every event of the recording, the warm-up and the rehearsals, and the application after each repair. */
  incidents: {
    checkout: "6e7a7ec4850db8614b700d6e13b2fd29c95827fef243f140e93c473c444e2b34",
    inventory: "d8321b42d97db73e2e83998324780e38ef62852d4eca049ae5ba1e4d6cabb3e8",
    payouts: "c5a5e91b3f0a164d2888016d1ef0d74e6411322123f8bdcf734909a544ecb6b1",
    orders: "f26536ab8c1036eebb81fc6cc0f765ea7ee773988af46040dba64f7dddbf10d5",
    holds: "93da55b05436effcdf345e73fb6673604030ac8dfc79ab9f179bcdaa21f1faae",
  },
  /** What the steps of `run` are given, by `stepOf`. */
  steps: [
    "df1b9fcffaedb34bc5ee2afaaef5dfa35a2a08d83437ec3de181d8d493a9da63",
    "40efb59f2a616621c23a3248cb7d66460f9f1c80a2e101a4f9c05931d166efbb",
    "76b98e570f86cacf321bdf34a9bc697577c696498414b5bc63f20b17763e7351",
    "d4e26fc99009403c9f17174686e53aff8d99ce3e522fdaa5fa7355b13fe5329a",
    "ee79f55b573d1268b95c0c748e0481eae55b7e9b4449f6a24faf58858f6ac63b",
    "cd49834fc000a208e12feb2864d25cce1d448c84c6c7f417ba20c088cd7bf32c",
    "11e6cde64524ace93edae3a7976e25e221cc7220c167b159ff15f12d03bf5c26",
  ],
  /** Files of the shop and of its three candidates, by `fileOf`. */
  files: [
    "8f22736100e7c937d72e87a3823b6f39167fad2d9db6d90cad402a67e77ca9d2",
    "059b857dfe0a8d3a45ffb433271eaf23ccab8433f41c44e7a27085e41a1a1eb9",
    "abf13910b202c94ee0cd8673be6ec66ed0b189b4b0afb236640e17775b54f2bd",
    "5e22d2f7db8ced81b0bc5424a971ad82b0271c33b6cdb22979c4b1062505ed1b",
    "1999e2263f73f1f1b854e97fc9d0bde97fcf6a991be0e471f47f9634c7808823",
    "6888f6f6c7c35199a87ce8c66b92f93ceb6c134e7e6c2c0eb140b53231e06f97",
    "1c66e5b7df31cb77af6cb24ba2e6b74ee82289aa10e5bd91781715cf32d56a98",
  ],
};

const PORT = 8080;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const wordsOf = (command: readonly string[]): string => sha256(JSON.stringify(command));
export const fileOf = (path: string, bytes: Uint8Array): string => digestOf([path, sha256(bytes)]);
const eventsOf = ({ warmUp, ordinary, cleanRoom, id }: Incident): readonly (readonly TraceEvent[])[] => [readTrace(tracePath(id)).events, warmUp, ordinary.events, cleanRoom.events];
const repairedOf = ({ app, interventions }: Incident): readonly string[] => interventions.map((each) => sha256(patched(app, each)));

export const liveOf = (incident: Incident): string => digestOf({ command: wordsOf(adapterOf(incident).serve(PORT, incident.app)), events: eventsOf(incident), repaired: repairedOf(incident) });

interface Known {
  readonly ask: string;
  readonly command: string;
  readonly events: ReadonlySet<string>;
  readonly repaired: ReadonlySet<string>;
  readonly workload: Incident["workload"];
}

let known: ReadonlyMap<string, Known> | undefined;
/** Those that still are what was read. One that was changed is as unknown as one from elsewhere. */
function incidentsRead(): ReadonlyMap<string, Known> {
  return (known ??= new Map(incidentIds.flatMap((id): [string, Known][] => {
    const incident = incidentOf(id);
    if (!Object.hasOwn(READ.incidents, id) || liveOf(incident) !== READ.incidents[id]) return [];
    const { ask, serve } = adapterOf(incident);
    return [[id, {
      ask: wordsOf(ask), command: wordsOf(serve(PORT, incident.app)), workload: incident.workload,
      events: new Set(eventsOf(incident).flat().map((event) => canonicalJson(event))), repaired: new Set(repairedOf(incident)),
    }]];
  })));
}

/** An event to the letter, or one of a warm-up whose length somebody chose, which is a number in it and nothing else. */
function hasEvent({ events, workload }: Known, event: unknown): boolean {
  if (events.has(canonicalJson(event))) return true;
  if (workload === undefined) return false;
  const { args, ...rest } = event as TraceEvent;
  return Object.entries(args ?? {}).some(([name, value]) => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= workload.most && events.has(canonicalJson({ ...rest, args: { ...args, [name]: workload.size } })));
}

const refuse = (what: string): never => {
  throw new UsageError(
    `${what} is not, to the letter, something that was read here before, so it does not get into a machine of a cluster: a snapshot would keep it, and every fork would start with it. No word is taken for it.\n` +
      "On this computer it runs as it is: --provider mock, and for diagnose and reproduce also --provider container",
  );
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** These keys and no other. Whatever stands under another one would get in without anybody having looked at it. */
const only = (value: Record<string, unknown>, ...names: string[]): boolean => Object.keys(value).sort().join() === [...names].sort().join();
const isCount = (value: unknown, most: number = Number.MAX_SAFE_INTEGER): boolean => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= most;
const isUuid = (value: unknown): boolean => typeof value === "string" && UUID.test(value);

/** One of the known fields of an environment, and in the form that it has where nothing else was put into it. */
const VARIABLES: Readonly<Record<string, RegExp>> = {
  PATH: /^(?:\/[a-z]{1,16}){1,4}(?::(?:\/[a-z]{1,16}){1,4}){0,15}$/,
  NODE_VERSION: /^\d{1,3}\.\d{1,3}\.\d{1,3}$/,
  YARN_VERSION: /^\d{1,3}\.\d{1,3}\.\d{1,3}$/,
  LANG: /^[a-z]{2}_[A-Z]{2}\.(?:utf8|UTF-8)$/,
};
const isEnvironment = (env: unknown): boolean => isRecord(env) && Object.entries(env).every(([name, value]) => Object.hasOwn(VARIABLES, name) && typeof value === "string" && VARIABLES[name]!.test(value));

function isJob(job: unknown, ask: string): boolean {
  if (!isRecord(job) || !only(job, "nonce", "seed", "events", "patch", "onInapplicable")) return false;
  const { nonce, seed, events, patch, onInapplicable } = job;
  if (!isUuid(nonce) || !isCount(seed, 2 ** 32 - 1) || !Array.isArray(events) || (onInapplicable !== "stop" && onInapplicable !== "skip")) return false;
  // Of one incident, all of it: the events of one do not go with the repair of another.
  return [...incidentsRead().values()].some((each) => each.ask === ask && events.every((event) => isRecord(event) && hasEvent(each, event)) && (patch === null || (typeof patch === "string" && each.repaired.has(sha256(patch)))));
}

/** Addresses on the open internet and a name for examples, which the smoke test's probe tries to reach. */
const OUTSIDE = canonicalJson({ ipv4: { host: "1.1.1.1", port: 443 }, ipv6: { host: "2606:4700:4700::1111", port: 443 }, name: "example.com" });
const isProbe = (input: Record<string, unknown>): boolean => {
  const { nonce, port, readyMs, increment, marker, mark, outside, reach } = input;
  return only(input, "nonce", "port", "readyMs", "increment", "marker", "mark", "outside", "reach") && isUuid(nonce) && port === PORT && isCount(readyMs, 600_000) && isCount(increment, 100) &&
    marker === "/forklab/marker.txt" && (mark === null || (typeof mark === "string" && /^(?:written by the source|changed by fork-a) of (?:\d{8}T\d{6}Z-[0-9a-f]{8}|[a-z]{1,8}-\d{1,4})\n$/.test(mark))) &&
    (outside === null || canonicalJson(outside) === OUTSIDE) &&
    Array.isArray(reach) && reach.length <= 10 && reach.every((each) => isRecord(each) && only(each, "name", "host", "port") && /^[a-z-]{1,20}$/.test(String(each["name"])) && /^[0-9a-f.:]{2,45}$/.test(String(each["host"])) && isCount(each["port"], 65_535));
};
/**
 * The one question that the run itself would ask of this machine, by what it keeps of it, and a number of its own. So nobody who has
 * something run can have the look take another name, another command or another variable for right.
 */
const isLook = (input: Record<string, unknown>, held: Held | null): boolean =>
  held !== null && isUuid(input["nonce"]) && isEnvironment(input["env"]) && [held.names.host, held.names.startedAs].every((name) => name.startsWith(OURS) && isName(name.slice(OURS.length))) &&
  JSON.stringify(input) === JSON.stringify(questionFor(held, input["nonce"] as string));

/** What each run puts before the names that it gives. */
const OURS = "forklab-";
/**
 * How this program calls machines, points and disks. The kernel of a machine takes its name, and its command gets that as a variable.
 * So a name is in every snapshot like anything else, and one that somebody made up would be a way in.
 */
const NAMES = /^(?:source|neighbour|stranger|bystander|control|recheck|fork-[ab]|pristine|incident|before-incident|contents-(?:before|after)|candidate-(?:dedupe-by-amount|log-only|root-cause)|(?:baseline|confirm|reduce|recheck|exact|reset|intervention|control|fork|restart)-\d{1,6})$/;
export const isName = (name: string): boolean => NAMES.test(name);

/** What each command may be given to read, by the command. */
const INPUTS: Readonly<Record<keyof Read["commands"], (input: Record<string, unknown> | null, command: string, held: Held | null) => boolean>> = {
  "the probe of the smoke test": (input) => input !== null && isProbe(input),
  "the look at the variables in a machine": (input, _command, held) => input !== null && isLook(input, held),
  "the reader of a disk": (input) => input === null,
  "a job for suspended tasks": (input, ask) => input !== null && only(input, "port", "readyMs", "job") && input["port"] === PORT && isCount(input["readyMs"], 600_000) && isJob(input["job"], ask),
  "a job for the shop on PostgreSQL": (input, ask) => input !== null && only(input, "readyMs", "job") && isCount(input["readyMs"], 600_000) && isJob(input["job"], ask),
  "a step of the shop of `run`": (input) => input !== null && isUuid(input["nonce"]) && READ.steps.includes(stepOf(input)),
};
/** A step's input, whatever number was drawn for it. */
export const stepOf = (input: Readonly<Record<string, unknown>>): string => digestOf({ ...input, nonce: "" });

/** The reader has a number of its own among its words, at this place. */
const READER_NONCE = 4;
export const readerWords = (command: readonly string[]): readonly string[] => (isUuid(command[READER_NONCE]) ? command.with(READER_NONCE, "") : command);

const isMachine = (command: readonly string[]): boolean => {
  const words = wordsOf(command);
  return Object.values(READ.machines).includes(words) || [...incidentsRead().values()].some((each) => each.command === words);
};
const nameOfCommand = (command: readonly string[]): keyof Read["commands"] | undefined => {
  const words = [wordsOf(command), wordsOf(readerWords(command))];
  return (Object.keys(READ.commands) as (keyof Read["commands"])[]).find((name) => words.includes(READ.commands[name]));
};
const hasFile = (path: string, bytes: Uint8Array): boolean => READ.files.includes(fileOf(path, bytes));

/** What this program lets into a machine of a cluster. There is no option for more, and none for somebody's word. */
export const approval: Approval = {
  image: (reference) => void imageKindOf(reference),
  /** Its variables get into every machine. Its command does not: each machine is given one of its own. */
  defaults(reference, { env }) {
    imageKindOf(reference);
    const odd = Object.keys(env).filter((name) => !isEnvironment({ [name]: env[name] }));
    if (odd.length === 0) return;
    const shown = odd.map((name) => nameShown(name) ?? "one whose name is not shown");
    throw new Error(`the image sets variables that the images known here do not have, or not in this form: ${shown.join(", ")}. No machine was started from it. The cluster has fetched the image, and may keep it`);
  },
  name: (name) => void (isName(name) || refuse("the name of a machine, a snapshot or a disk")),
  machine: (command) => void (isMachine(command) || refuse("what a machine was to be started with")),
  command(command, input, held) {
    const name = nameOfCommand(command);
    if (name === undefined) return refuse("a command for a machine");
    let given: unknown = null;
    try {
      given = input === "" ? null : JSON.parse(input);
    } catch {
      return refuse(`what ${name} was to read`);
    }
    // It is the text that goes there, and not what was read from it: with a name in it twice, only the last is seen here.
    if (given !== null && JSON.stringify(given) !== input) return refuse(`what ${name} was to read`);
    if ((given !== null && !isRecord(given)) || !INPUTS[name](given as Record<string, unknown> | null, wordsOf(command), held)) return refuse(`what ${name} was to read`);
  },
  file: (path, bytes) => void (hasFile(path, bytes) || refuse("a file for a machine")),
};

/**
 * The same before a cluster is called at all, and in the words of whoever gave it. A part that does not say what it is of cannot be
 * compared, and so it is refused as well.
 */
export function assertRead(parts: readonly Part[]): void {
  for (const { what, text, words, path, events, repaired, machine } of parts) {
    const all = [...incidentsRead().values()];
    const is =
      machine !== undefined ? isName(machine)
      : path !== undefined ? hasFile(path, new TextEncoder().encode(text))
      : words !== undefined ? isMachine(words) || nameOfCommand(words) !== undefined
      : events !== undefined ? all.some((each) => events.every((event) => hasEvent(each, event)))
      : repaired !== undefined && all.some((each) => repaired.every((source) => each.repaired.has(sha256(source))));
    if (!is) refuse(what);
  }
}
