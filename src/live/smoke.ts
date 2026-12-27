import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { BlockState, NetState, OciMachine } from "virtax";
import { canonicalJson, digestOf, sha256 } from "../core/canonical.ts";
import { quoted } from "../core/foreign.ts";
import { asLines } from "../core/visible.ts";
import { onTape, type Emit } from "../experiment/events.ts";
import { USUAL_SIZE, type Size } from "../providers/virtax/capacity.ts";
import { problemOf, type CleanupReceipt } from "../providers/provider.ts";
import { NOT_PINNED, pinnedIn } from "../providers/virtax/proven-image.ts";
import type { Journal } from "../providers/virtax/journal.ts";
import { atMost } from "../providers/virtax/transport.ts";
import { AS_ROOT, messageOf, NET, RUN_LABEL, VirtaxRun, type Resource, type Timing } from "../providers/virtax/virtax-run.ts";
import { approval } from "./approved.ts";
import type { Contents } from "./capture-policy.ts";
import { sdkVersion, type Connection } from "./connection.ts";

const ROOT = join(import.meta.dirname, "../..");
const COUNTER = readFileSync(join(ROOT, "fixtures/smoke/counter.mjs"), "utf8");
const PROBE = readFileSync(join(ROOT, "fixtures/smoke/probe.mjs"), "utf8");
const PORT = 8080;
/** Where the service listens that says who it is to anybody who gets there, and does nothing else. */
const INERT_PORT = 8081;
const SERVE = ["node", "--input-type=module", "-e", COUNTER, String(PORT), String(INERT_PORT)] as const;
const PROBE_COMMAND = ["node", "--input-type=module", "-e", PROBE] as const;
/** What the machines of this test are given besides their image. It is all of this repository's own. */
export const SMOKE_CONTENTS: Contents = {
  own: null,
  parts: ([["the counter service", SERVE], ["the probe", PROBE_COMMAND]] as const).map(([what, words]) => ({ what, words, text: words.join("\n") })),
};
const WORKSPACE = "/forklab";
/** Far more than the one file that belongs there. */
const MOST_STORED = 100;
const MARKER = posix.join(WORKSPACE, "marker.txt");
/** Addresses that answer from the open internet, and a name that is reserved for examples. A fork that gets to one of them has a way out. */
const OUTSIDE = { ipv4: { host: "1.1.1.1", port: 443 }, ipv6: { host: "2606:4700:4700::1111", port: 443 }, name: "example.com" };

/** Everything that decides what a passed smoke test means. A proof made by other code is no proof for this one. */
export const CODE_SHA256 = digestOf(
  [...["virtax-run", "calls", "capacity", "guest-exec", "transport", "journal", "sweep", "storage", "proven-image", "cut-off", "as-asked", "inside"].map((name) => `src/providers/virtax/${name}.ts`), "src/core/secrets.ts", "src/live/smoke.ts", "fixtures/environment/look.mjs", "fixtures/smoke/counter.mjs", "fixtures/smoke/probe.mjs"].map((path) =>
    sha256(readFileSync(join(ROOT, path))),
  ),
);

export type Area = "memory" | "disk" | "isolation" | "egress" | "network";
export type SmokeSchema = "forklab.smoke/1" | "forklab.smoke/2";
export type Proofs = Readonly<Partial<Record<Area, ProofStatus>>>;

const FIRST = {
  memory: ["source-counter-starts-at-0", "source-counter-reaches-7", "fork-a-inherits-memory", "fork-b-inherits-memory"],
  disk: ["source-starts-without-marker", "source-writes-marker", "source-stores-only-the-marker", "fork-a-inherits-disk", "fork-b-inherits-disk"],
  isolation: ["machines-and-boot-disks-differ", "fork-a-changes", "source-unchanged", "fork-b-unchanged"],
  egress: ["source-egress-off", "fork-a-egress-off", "fork-b-egress-off", "fork-a-cannot-connect-out", "fork-b-cannot-connect-out"],
} as const;

/**
 * Every check there has to be, by what it proves. One that is missing counts against the proof as much as a failed one. A
 * file is held to the rules that it was made by: those of the first kind say nothing of whether machines reach each other.
 */
const REQUIRED: Readonly<Record<SmokeSchema, Readonly<Partial<Record<Area, readonly string[]>>>>> = {
  "forklab.smoke/1": FIRST,
  "forklab.smoke/2": {
    ...FIRST,
    disk: [...FIRST.disk, "fork-a-reads-its-disk", "fork-b-reads-its-disk"],
    isolation: [...FIRST.isolation, "source-reads-its-disk-again", "fork-b-reads-its-disk-again"],
    egress: [
      ...FIRST.egress, "neighbour-egress-off", "stranger-egress-off",
      "fork-a-cannot-connect-out-ipv6", "fork-b-cannot-connect-out-ipv6", "fork-a-cannot-ask-for-names", "fork-b-cannot-ask-for-names",
    ],
    network: [
      "networks-are-their-own", "neighbour-reaches-source-alone", "source-reaches-its-neighbour-alone", "fork-a-reaches-nobody", "fork-b-reaches-nobody", "stranger-reaches-nobody",
      "neighbour-still-reaches-source",
    ],
  },
};
/** Where one of these does not hold, nothing is wrong with the machine. It could not be told whether its disk was read, or its memory. */
const CANNOT_TELL: readonly string[] = ["fork-a-reads-its-disk", "fork-b-reads-its-disk", "source-reads-its-disk-again", "fork-b-reads-its-disk-again"];
const SCHEMA = "forklab.smoke/2";
const NOW = REQUIRED[SCHEMA];
/** Whether this is a smoke test's evidence of a kind that is known here, the earlier one of the recorded runs included. */
export const isSmoke = (schema: unknown): schema is SmokeSchema => typeof schema === "string" && Object.hasOwn(REQUIRED, schema);
export const areasOf = (schema: SmokeSchema) => Object.keys(REQUIRED[schema]) as Area[];

export interface SmokeCheck {
  readonly id: string;
  readonly proves: Area;
  readonly pass: boolean;
  readonly expected: unknown;
  readonly actual: unknown;
}

interface Service {
  readonly instance: string;
  readonly counter: number;
  readonly pid: number;
}

interface Attempt {
  readonly connected: boolean;
  readonly why: string;
  /** Which service answered, by what it drew when it started. */
  readonly said: string | null;
}

/** What a probe found inside a machine, as it reported it. */
export interface Probe {
  readonly first: Service;
  readonly increments: readonly number[];
  readonly service: Service;
  readonly marker: string | null;
  readonly pageCacheDropped: boolean;
  /** What reading the marker had the kernel fetch from storage after that, or null where it does not count. Not in files of the first kind. */
  readonly fetchedBytes?: number | null;
  /** In files of the first kind only: one attempt to get out, over IPv4. */
  readonly outbound?: { readonly connected: boolean; readonly why: string } | null;
  readonly outside?: { readonly ipv4: Attempt; readonly ipv6: Attempt; readonly name: { readonly answered: boolean; readonly why: string } } | null;
  readonly reached?: readonly (Attempt & { readonly name: string })[];
  /** What the machine takes itself for. Shown, and never judged. */
  readonly network?: { readonly addresses: readonly { readonly name: string; readonly family: string; readonly address: string; readonly linkLocal: boolean }[]; readonly nameServers: readonly string[] | null };
}

/** `inconclusive`: all that was found is as it should be, and it could have come from somewhere else than what is to be proven. */
export type ProofStatus = "passed" | "failed" | "not-reached" | "inconclusive";

export interface SmokeBody {
  readonly schema: SmokeSchema;
  readonly run: { readonly id: string; readonly label: string; readonly startedAt: string; readonly finishedAt: string };
  /** What this side was set up with. Says nothing about any cluster. */
  readonly client: { readonly apiSha256: string; readonly sdk: string; readonly node: string; readonly platform: string; readonly codeSha256: string };
  /** What answered. Says nothing about whether it can run or fork a machine. */
  readonly cluster: { readonly build: string; readonly live: boolean };
  /** The reference asked for, and the digest the cluster says it booted, or null if it did not say. */
  readonly image: string;
  readonly imageDigest: string | null;
  /** What each machine had. Evidence of the first kind does not say. */
  readonly size?: Size;
  /** What was shown, area by area. `memory` is the proof that RAM is carried into forks, and only the checks decide it. */
  readonly proofs: Proofs;
  readonly checks: readonly SmokeCheck[];
  readonly probes: readonly { readonly machine: string; readonly moment: string; readonly found: Probe }[];
  readonly timings: readonly Timing[];
  readonly resources: readonly Resource[];
  readonly cleanup: CleanupReceipt;
  /** What ended the test early. */
  readonly error: string | null;
  readonly outcome: "passed" | "failed" | "inconclusive";
}

export interface SmokeEvidence {
  /** SHA-256 of the canonical JSON of `body`. Finds a changed file; it is no signature. */
  readonly digest: string;
  readonly body: SmokeBody;
}

export interface SmokeOptions {
  readonly connection: Connection;
  readonly runId: string;
  readonly image: string;
  readonly emit: Emit;
  readonly waitMs?: number;
  readonly retryMs?: number;
  /** Longest wait for the answer to one call that does not itself wait for a machine, disk or point. */
  readonly callMs?: number;
  readonly execTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly journal?: Journal;
  readonly size?: Size;
  /** Values that never go into a machine, whatever they look like. */
  readonly secrets?: readonly string[];
  /** When whatever is left of the test is overdue. */
  readonly expires?: string;
}

/** The status of each area, worked out from the checks alone. */
export function proofsFrom({ schema, checks }: Pick<SmokeBody, "schema" | "checks">): Proofs {
  const status = (area: Area): ProofStatus => {
    const found = REQUIRED[schema][area]!.map((id) => checks.filter((check) => check.id === id));
    const broken = found.flat().filter(({ pass }) => !pass);
    if (broken.some(({ id }) => !CANNOT_TELL.includes(id))) return "failed";
    if (!found.every((same) => same.length === 1)) return "not-reached";
    return broken.length > 0 ? "inconclusive" : "passed";
  };
  return Object.fromEntries(areasOf(schema).map((area) => [area, status(area)]));
}

/** Passed means every proof there is, no early end, and nothing left on the cluster. Only what passed vouches for anything. */
export function outcomeOf(body: Pick<SmokeBody, "schema" | "checks" | "cleanup" | "error">): SmokeBody["outcome"] {
  const proofs = Object.values(proofsFrom(body));
  if (body.error !== null || body.cleanup.left.length > 0 || proofs.some((status) => status === "failed" || status === "not-reached")) return "failed";
  return proofs.includes("inconclusive") ? "inconclusive" : "passed";
}

/**
 * Starts a counter that lives in memory alone, captures the running machine, forks it twice, and looks inside all three. Then
 * it starts a neighbour on the source's network and a stranger of another run, and has all five try to reach each other. Never
 * rejects: what goes wrong is in the evidence, and what was made is removed either way.
 */
export async function runSmoke(options: SmokeOptions): Promise<SmokeBody> {
  const { connection, runId, image } = options;
  const tape = onTape(options.emit);
  const { emit } = tape;
  const signal = options.signal === undefined ? tape.signal : AbortSignal.any([options.signal, tape.signal]);
  const { client } = connection;
  const size = options.size ?? USUAL_SIZE;
  const startedAt = new Date().toISOString();
  const checks: SmokeCheck[] = [];
  const probes: SmokeBody["probes"][number][] = [];
  const timings: Timing[] = [];
  const resources: Resource[] = [];
  let imageDigest: string | null = null;
  let error: string | null = null;
  let cleanup: CleanupReceipt;

  const timed = (timing: Timing) => {
    timings.push(timing);
    emit("operation.timed", timing);
  };
  const runOf = (id: string) => new VirtaxRun({
    client,
    cluster: connection.live ? "real" : "vendor-fake",
    approval,
    runId: id,
    ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
    ...(options.retryMs === undefined ? {} : { retryMs: options.retryMs }),
    ...(options.callMs === undefined ? {} : { callMs: options.callMs }),
    signal,
    ...(options.journal === undefined ? {} : { journal: options.journal }),
    size,
    ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
    ...(options.expires === undefined ? {} : { expires: options.expires }),
    observe: {
      timed,
      image: (resolved) => {
        imageDigest = resolved.digest;
        emit("image.resolved", resolved);
      },
      created: (resource) => {
        resources.push(resource);
        emit("resource.created", { ...resource, label: `${RUN_LABEL}=${id}` });
      },
      waiting: (machine, why) => emit("machine.waiting", { machine, why }),
      call: (record) => emit("call.problem", record),
      attempt: (record) => emit("call.attempt", record),
      storage: (seen) => emit("storage.seen", seen),
    },
  });
  const [run, others] = [runOf(runId), runOf(`${runId}-stranger`)];

  const check = (id: string, expected: unknown, actual: unknown) => {
    const proves = areasOf(SCHEMA).find((area) => NOW[area]!.includes(id));
    if (proves === undefined) throw new Error(`check ${id} is not among the required ones`);
    const result: SmokeCheck = { id, proves, pass: canonicalJson(expected) === canonicalJson(actual), expected, actual };
    checks.push(result);
    emit("check.finished", result);
  };

  /** The page cache is memory, and a fork has its source's. So that a marker is right says nothing of a disk until it was fetched from one. */
  const fromDisk = (id: string, { pageCacheDropped, fetchedBytes = null }: Probe) =>
    check(id, { pageCacheDropped: true, fetched: true }, { pageCacheDropped, fetched: fetchedBytes === null ? null : fetchedBytes > 0 });

  /** Asks the probe inside a machine. Rejects unless it answers in full. */
  const ask = async (machine: OciMachine, name: string, moment: string, job: { increment?: number; mark?: string; outside?: typeof OUTSIDE; reach?: readonly { name: string; host: string; port: number }[] } = {}) => {
    signal.throwIfAborted();
    const nonce = randomUUID();
    const timeoutMs = options.execTimeoutMs ?? 60_000;
    const input = JSON.stringify({
      nonce, port: PORT, readyMs: 20_000, increment: job.increment ?? 0, marker: MARKER, mark: job.mark ?? null, outside: job.outside ?? null, reach: job.reach ?? [],
    });
    const started = performance.now();
    // Each run knows only its own machines.
    const ran = await (name === "stranger" ? others : run).exec(machine, PROBE_COMMAND, { input, timeoutMs });
    timed({ operation: `${name}.probe.${moment}`, ms: Math.round((performance.now() - started) * 10) / 10 });
    const problem = problemOf(ran, timeoutMs);
    if (ran.timedOut) throw new Error(`the probe in ${name} ${problem}`);
    if (problem !== null) throw new Error(`the probe in ${name} ${problem}: ${quoted(ran.stderr.trim().slice(-500) || "no message")}`);
    const found = readProbe(ran.stdout, nonce);
    probes.push({ machine: machine.id, moment, found });
    return found;
  };

  const forkTimed = async (point: Parameters<VirtaxRun["fork"]>[0], name: string) => {
    const started = performance.now();
    const machine = await run.fork(point, name);
    const found = await ask(machine, name, "inherited");
    // From asking for the disk copy to an answer from inside.
    timed({ operation: `${name}.fork-to-answer`, ms: Math.round((performance.now() - started) * 10) / 10 });
    // Asked apart, because a blocked connection takes seconds to give up and is no part of the fork.
    const { outside } = await ask(machine, name, "egress", { outside: OUTSIDE });
    return { machine, found, outside };
  };

  emit("smoke.started", { image, build: connection.build, label: `${RUN_LABEL}=${runId}` });
  try {
    const source = await run.boot("source", image, SERVE);
    const fresh = await ask(source, "source", "fresh");
    check("source-counter-starts-at-0", 0, fresh.service.counter);
    check("source-starts-without-marker", null, fresh.marker);

    const marker = `written by the source of ${runId}\n`;
    const counted = await ask(source, "source", "counted", { increment: 7, mark: marker });
    const held: Service = { ...fresh.service, counter: 7 };
    check("source-counter-reaches-7", { increments: [1, 2, 3, 4, 5, 6, 7], service: held }, { increments: counted.increments, service: counted.service });
    check("source-writes-marker", marker, counted.marker);
    // The SDK keeps a whole list in memory before it gives it out. What runs in the machine could make it as long as it likes.
    const stored = await run.read("source.fs.list", () => atMost(MOST_STORED, () => client.machine.fs.list(source, WORKSPACE, AS_ROOT)));
    check("source-stores-only-the-marker", ["marker.txt"], stored === null ? `more than ${MOST_STORED} entries` : stored.map((entry) => entry.name));

    const point = await run.capture(source, "incident");
    const a = await forkTimed(point, "fork-a");
    const b = await forkTimed(point, "fork-b");
    // `first` is what each fork said before anything was asked of it. The process and its random id have to be the source's.
    for (const [name, { found, outside }] of [["fork-a", a], ["fork-b", b]] as const) {
      check(`${name}-inherits-memory`, held, found.first);
      check(`${name}-inherits-disk`, marker, found.marker);
      fromDisk(`${name}-reads-its-disk`, found);
      check(`${name}-cannot-connect-out`, false, outside?.ipv4.connected ?? null);
      check(`${name}-cannot-connect-out-ipv6`, false, outside?.ipv6.connected ?? null);
      check(`${name}-cannot-ask-for-names`, false, outside?.name.answered ?? null);
    }

    const machines = await Promise.all([source, a.machine, b.machine].map((machine) => run.read("machine.get", () => client.machine.get(machine))));
    const bootDisks = machines.map(({ devices }) => devices.find((device): device is BlockState => device.kind === "block" && device.boot)?.disk);
    const distinct = (ids: readonly unknown[]) => new Set(ids.filter((id) => id !== undefined)).size;
    check("machines-and-boot-disks-differ", { machines: 3, bootDisks: 3 }, { machines: distinct(machines.map(({ id }) => id)), bootDisks: distinct(bootDisks) });

    const other = `changed by fork-a of ${runId}\n`;
    const changed = await ask(a.machine, "fork-a", "changed", { increment: 5, mark: other });
    check("fork-a-changes", { service: { ...held, counter: 12 }, marker: other }, { service: changed.service, marker: changed.marker });
    const sourceAfter = await ask(source, "source", "after-fork-a-changed");
    check("source-unchanged", { service: held, marker }, { service: sourceAfter.service, marker: sourceAfter.marker });
    fromDisk("source-reads-its-disk-again", sourceAfter);
    const bAfter = await ask(b.machine, "fork-b", "after-fork-a-changed");
    check("fork-b-unchanged", { service: held, marker }, { service: bAfter.service, marker: bAfter.marker });
    fromDisk("fork-b-reads-its-disk-again", bAfter);

    // On one network machines reach each other, as the vendor says. Only where that is seen does it mean anything that others do not.
    const neighbour = await run.boot("neighbour", image, SERVE, { beside: "source" });
    const stranger = await others.boot("stranger", image, SERVE);
    const all = { source, neighbour, "fork-a": a.machine, "fork-b": b.machine, stranger };
    await reachability(all);
  } catch (caught) {
    error = messageOf(caught);
    emit("run.failed", { message: error });
  } finally {
    const started = performance.now();
    const receipts = await Promise.all([run, others].map((each) => each.cleanup().catch((caught: unknown): CleanupReceipt => ({ removed: [], left: [{ id: "unknown", why: messageOf(caught) }] }))));
    cleanup = { removed: receipts.flatMap(({ removed }) => removed), left: receipts.flatMap(({ left }) => left) };
    timed({ operation: "cleanup", ms: Math.round((performance.now() - started) * 10) / 10 });
    emit("cleanup.finished", cleanup);
    error ??= tape.problem();
  }

  return {
    schema: SCHEMA,
    run: { id: runId, label: `${RUN_LABEL}=${runId}`, startedAt, finishedAt: new Date().toISOString() },
    client: { apiSha256: connection.apiSha256, sdk: sdkVersion, node: process.version, platform: `${process.platform}-${process.arch}`, codeSha256: CODE_SHA256 },
    cluster: { build: connection.build, live: connection.live },
    image,
    imageDigest,
    size,
    proofs: proofsFrom({ schema: SCHEMA, checks }),
    checks,
    probes,
    timings,
    resources,
    cleanup,
    error,
    outcome: outcomeOf({ schema: SCHEMA, checks, cleanup, error }),
  };

  /** Who gets to whom. Each says first that its own service listens, or that nobody gets there would show nothing. */
  async function reachability(all: Readonly<Record<string, OciMachine>>): Promise<void> {
    const names = Object.keys(all);
    const seen = await Promise.all(names.map(async (name) => {
      const { id, devices } = await run.read(`${name}.machine.get`, () => client.machine.get(all[name]!));
      const nets = devices.filter((device): device is NetState => device.kind === "net");
      check(`${name}-egress-off`, [{ name: NET, egress: false }], nets.map(({ name: net, egress }) => ({ name: net, egress })));
      return { name, id: id as string, net: nets[0]! };
    }));
    const networks = await Promise.all([...new Set(seen.map(({ net }) => net.network))].map(async (id) => {
      const { extern } = await run.read("network.get", () => client.network.get(id));
      return { id, extern: extern !== undefined, members: await run.read("network.members", () => client.network.members(id)) };
    }));
    const nameOf = (id: string) => seen.find((each) => each.id === id)?.name ?? id;
    check(
      "networks-are-their-own",
      [["fork-a"], ["fork-b"], ["neighbour", "source"], ["stranger"]].map((members) => ({ extern: false, members })),
      networks.map(({ extern, members }) => ({ extern, members: members.map(({ machine }) => nameOf(machine)).sort() })).sort((one, other) => (one.members.join() < other.members.join() ? -1 : 1)),
    );

    const service = new Map<string, string>();
    for (const name of names) service.set(name, (await ask(all[name]!, name, "listens")).service.instance);
    /** True where the very service answered that was looked for, and false where nobody did. */
    const tried = async (name: string, moment: string, targets: readonly string[]) => {
      const reach = [{ name: "itself", host: "127.0.0.1", port: INERT_PORT }, ...targets.map((target) => ({ name: target, host: seen.find((each) => each.name === target)!.net.ip, port: INERT_PORT }))];
      const { reached } = await ask(all[name]!, name, moment, { reach });
      return Object.fromEntries(reached!.map(({ name: target, connected, said }) => [target, !connected ? false : said === service.get(target === "itself" ? name : target) ? true : `another service answered: ${said}`]));
    };
    const only = (name: string, ...reachable: string[]) => Object.fromEntries(["itself", ...names.filter((each) => each !== name)].map((target) => [target, target === "itself" || reachable.includes(target)]));
    for (const [id, name, ...reachable] of [
      ["neighbour-reaches-source-alone", "neighbour", "source"], ["source-reaches-its-neighbour-alone", "source", "neighbour"],
      ["fork-a-reaches-nobody", "fork-a"], ["fork-b-reaches-nobody", "fork-b"], ["stranger-reaches-nobody", "stranger"],
    ] as const) {
      check(id, only(name, ...reachable), await tried(name, "reach", names.filter((each) => each !== name)));
    }
    // Asked again after the others. Or the source may have fallen silent before they tried.
    check("neighbour-still-reaches-source", { itself: true, source: true }, await tried("neighbour", "reach-again", ["source"]));
  }
}

export function sealSmoke(body: SmokeBody): SmokeEvidence {
  return { digest: digestOf(body), body };
}

function readProbe(stdout: string, nonce: string): Probe {
  const prefix = `FORKLAB-PROBE ${nonce} `;
  const lines = stdout.split("\n").filter((line) => line.startsWith(prefix));
  if (lines.length !== 1) throw new Error(`expected one answer from the probe, found ${lines.length}`);
  const found = JSON.parse(lines[0]!.slice(prefix.length)) as Probe;
  const isService = (value: Service | undefined) =>
    typeof value?.instance === "string" && value.instance.length === 36 && Number.isInteger(value.counter) && Number.isInteger(value.pid);
  const whole =
    isService(found.first) &&
    isService(found.service) &&
    Array.isArray(found.increments) &&
    found.increments.every(Number.isInteger) &&
    (found.marker === null || typeof found.marker === "string") &&
    typeof found.pageCacheDropped === "boolean" &&
    (found.fetchedBytes === null || Number.isSafeInteger(found.fetchedBytes)) &&
    (found.outside === null || (typeof found.outside?.ipv4?.connected === "boolean" && typeof found.outside.ipv6?.connected === "boolean" && typeof found.outside.name?.answered === "boolean")) &&
    Array.isArray(found.reached) &&
    found.reached.every((each) => typeof each?.name === "string" && typeof each.connected === "boolean" && (each.said === null || typeof each.said === "string"));
  if (!whole) throw new Error("the probe's answer does not have the expected shape");
  return found;
}

export function formatSmoke({ body, digest }: SmokeEvidence): string {
  const out = [
    body.cluster.live ? `Cluster    live, build ${body.cluster.build}` : `Cluster    NOT LIVE: the vendor's fake control plane, no microVMs`,
    `Run        ${body.run.label}`,
    `Image      ${body.image} (${body.imageDigest ?? "the cluster gave no digest"})`,
    "",
  ];
  for (const area of areasOf(body.schema)) {
    out.push(`  ${area.padEnd(9)}  ${body.proofs[area]!.toUpperCase()}`);
    for (const check of body.checks.filter((each) => each.proves === area && !each.pass)) {
      out.push(`             - ${check.id}: found ${JSON.stringify(check.actual)}, expected ${JSON.stringify(check.expected)}`);
    }
  }
  const inherited = body.probes.filter(({ moment }) => moment === "inherited");
  if (inherited.some(({ found }) => !found.pageCacheDropped)) {
    out.push("  Note: a fork's page cache could not be dropped, so its marker may have been read from inherited memory");
  } else if (Object.values(body.proofs).includes("inconclusive")) {
    out.push("  Note: the page cache was dropped, and the kernel does not say that a marker was then fetched from storage");
  }
  out.push("", "Measured here, one sample each, in ms");
  for (const { operation, ms } of body.timings) out.push(`  ${String(ms).padStart(9)}  ${operation}`);
  out.push("", "Made on the cluster");
  for (const { type, id, name } of body.resources) out.push(`  ${type.padEnd(7)}  ${id}  ${name}`);
  out.push("", `Cleanup    ${body.cleanup.removed.length} removed, ${body.cleanup.left.length} left`);
  if (body.error !== null) out.push(`Error      ${body.error}`);
  if (body.imageDigest === null && pinnedIn(body.image) === null) out.push(`Note       This vouches for no other run: ${NOT_PINNED}`);
  out.push(`Outcome    ${body.outcome.toUpperCase()}`, `Digest     ${digest}`);
  return asLines(out);
}
