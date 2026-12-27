import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { BlockState, NetState, OciMachine } from "virtax";
import { canonicalJson, digestOf, sha256 } from "../core/canonical.ts";
import { asLines } from "../core/visible.ts";
import { onTape, type Emit } from "../experiment/events.ts";
import type { CleanupReceipt } from "../providers/provider.ts";
import { NOT_PINNED, pinnedIn } from "../providers/virtax/proven-image.ts";
import type { Journal } from "../providers/virtax/journal.ts";
import { AS_ROOT, messageOf, NET, RUN_LABEL, VirtaxRun, type Resource, type Timing } from "../providers/virtax/virtax-run.ts";
import { sdkVersion, type Connection } from "./connection.ts";

const ROOT = join(import.meta.dirname, "../..");
const COUNTER = readFileSync(join(ROOT, "fixtures/smoke/counter.mjs"), "utf8");
const PROBE = readFileSync(join(ROOT, "fixtures/smoke/probe.mjs"), "utf8");
const PORT = 8080;
const WORKSPACE = "/forklab";
const MARKER = posix.join(WORKSPACE, "marker.txt");
/** Any address that answers from the open internet. A fork that reaches it has a way out. */
const OUTSIDE = { host: "1.1.1.1", port: 443 };

/** Everything that decides what a passed smoke test means. A proof made by other code is no proof for this one. */
export const CODE_SHA256 = digestOf(
  [...["virtax-run", "calls", "transport", "journal", "sweep", "proven-image"].map((name) => `src/providers/virtax/${name}.ts`), "src/live/smoke.ts", "fixtures/smoke/counter.mjs", "fixtures/smoke/probe.mjs"].map((path) =>
    sha256(readFileSync(join(ROOT, path))),
  ),
);

export type Area = "memory" | "disk" | "isolation" | "egress";

/** Every check there has to be, by what it proves. One that is missing counts against the proof as much as a failed one. */
const REQUIRED: Readonly<Record<Area, readonly string[]>> = {
  memory: ["source-counter-starts-at-0", "source-counter-reaches-7", "fork-a-inherits-memory", "fork-b-inherits-memory"],
  disk: ["source-starts-without-marker", "source-writes-marker", "source-stores-only-the-marker", "fork-a-inherits-disk", "fork-b-inherits-disk"],
  isolation: ["machines-and-boot-disks-differ", "fork-a-changes", "source-unchanged", "fork-b-unchanged"],
  egress: ["source-egress-off", "fork-a-egress-off", "fork-b-egress-off", "fork-a-cannot-connect-out", "fork-b-cannot-connect-out"],
};
const AREAS = Object.keys(REQUIRED) as Area[];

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

/** What a probe found inside a machine, as it reported it. */
export interface Probe {
  readonly first: Service;
  readonly increments: readonly number[];
  readonly service: Service;
  readonly marker: string | null;
  readonly pageCacheDropped: boolean;
  readonly outbound: { readonly connected: boolean; readonly why: string } | null;
}

export type ProofStatus = "passed" | "failed" | "not-reached";

export interface SmokeBody {
  readonly schema: "forklab.smoke/1";
  readonly run: { readonly id: string; readonly label: string; readonly startedAt: string; readonly finishedAt: string };
  /** What this side was set up with. Says nothing about any cluster. */
  readonly client: { readonly apiSha256: string; readonly sdk: string; readonly node: string; readonly platform: string; readonly codeSha256: string };
  /** What answered. Says nothing about whether it can run or fork a machine. */
  readonly cluster: { readonly build: string; readonly live: boolean };
  /** The reference asked for, and the digest the cluster says it booted, or null if it did not say. */
  readonly image: string;
  readonly imageDigest: string | null;
  /** What was shown, area by area. `memory` is the proof that RAM is carried into forks, and only the checks decide it. */
  readonly proofs: Readonly<Record<Area, ProofStatus>>;
  readonly checks: readonly SmokeCheck[];
  readonly probes: readonly { readonly machine: string; readonly moment: string; readonly found: Probe }[];
  readonly timings: readonly Timing[];
  readonly resources: readonly Resource[];
  readonly cleanup: CleanupReceipt;
  /** What ended the test early. */
  readonly error: string | null;
  readonly outcome: "passed" | "failed";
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
  readonly execTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly journal?: Journal;
}

/** The status of each area, worked out from the checks alone. */
export function proofsFrom(checks: readonly SmokeCheck[]): Record<Area, ProofStatus> {
  const status = (area: Area): ProofStatus => {
    const found = REQUIRED[area].map((id) => checks.filter((check) => check.id === id));
    if (found.some((same) => same.some((check) => !check.pass))) return "failed";
    return found.every((same) => same.length === 1) ? "passed" : "not-reached";
  };
  return Object.fromEntries(AREAS.map((area) => [area, status(area)])) as Record<Area, ProofStatus>;
}

/** Passed means every proof there is, no early end, and nothing left on the cluster. */
export function outcomeOf(body: Pick<SmokeBody, "checks" | "cleanup" | "error">): SmokeBody["outcome"] {
  const proven = Object.values(proofsFrom(body.checks)).every((status) => status === "passed");
  return proven && body.error === null && body.cleanup.left.length === 0 ? "passed" : "failed";
}

/**
 * Starts a counter that lives in memory alone, captures the running machine, forks it twice, and looks inside all three.
 * Never rejects: what goes wrong is in the evidence, and the run's resources are removed either way.
 */
export async function runSmoke(options: SmokeOptions): Promise<SmokeBody> {
  const { connection, runId, image } = options;
  const tape = onTape(options.emit);
  const { emit } = tape;
  const signal = options.signal === undefined ? tape.signal : AbortSignal.any([options.signal, tape.signal]);
  const { client } = connection;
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
  const run = new VirtaxRun({
    client,
    runId,
    ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
    ...(options.retryMs === undefined ? {} : { retryMs: options.retryMs }),
    signal,
    ...(options.journal === undefined ? {} : { journal: options.journal }),
    observe: {
      timed,
      image: (resolved) => {
        imageDigest = resolved.digest;
        emit("image.resolved", resolved);
      },
      created: (resource) => {
        resources.push(resource);
        emit("resource.created", { ...resource, label: `${RUN_LABEL}=${runId}` });
      },
      waiting: (machine, why) => emit("machine.waiting", { machine, why }),
    },
  });

  const check = (id: string, expected: unknown, actual: unknown) => {
    const proves = AREAS.find((area) => REQUIRED[area].includes(id));
    if (proves === undefined) throw new Error(`check ${id} is not among the required ones`);
    const result: SmokeCheck = { id, proves, pass: canonicalJson(expected) === canonicalJson(actual), expected, actual };
    checks.push(result);
    emit("check.finished", result);
  };

  /** Asks the probe inside a machine. Rejects unless it answers in full. */
  const ask = async (machine: OciMachine, name: string, moment: string, job: { increment?: number; mark?: string; outbound?: typeof OUTSIDE } = {}) => {
    signal.throwIfAborted();
    const nonce = randomUUID();
    const timeoutMs = options.execTimeoutMs ?? 60_000;
    const input = JSON.stringify({
      nonce, port: PORT, readyMs: 20_000, increment: job.increment ?? 0, marker: MARKER, mark: job.mark ?? null, outbound: job.outbound ?? null,
    });
    const started = performance.now();
    const ran = await run.exec(machine, ["node", "--input-type=module", "-e", PROBE], { input, timeoutMs });
    timed({ operation: `${name}.probe.${moment}`, ms: Math.round((performance.now() - started) * 10) / 10 });
    if (ran.timedOut) throw new Error(`the probe in ${name} gave no answer within ${timeoutMs} ms`);
    if (ran.code !== 0) throw new Error(`the probe in ${name} ended with code ${ran.code}: ${ran.stderr.trim().slice(-500) || "no message"}`);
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
    const { outbound } = await ask(machine, name, "egress", { outbound: OUTSIDE });
    return { machine, found, outbound };
  };

  emit("smoke.started", { image, build: connection.build, label: `${RUN_LABEL}=${runId}` });
  try {
    const source = await run.boot("source", image, ["node", "--input-type=module", "-e", COUNTER, String(PORT)]);
    const fresh = await ask(source, "source", "fresh");
    check("source-counter-starts-at-0", 0, fresh.service.counter);
    check("source-starts-without-marker", null, fresh.marker);

    const marker = `written by the source of ${runId}\n`;
    const counted = await ask(source, "source", "counted", { increment: 7, mark: marker });
    const held: Service = { ...fresh.service, counter: 7 };
    check("source-counter-reaches-7", { increments: [1, 2, 3, 4, 5, 6, 7], service: held }, { increments: counted.increments, service: counted.service });
    check("source-writes-marker", marker, counted.marker);
    const stored = await client.machine.fs.list(source, WORKSPACE, AS_ROOT);
    check("source-stores-only-the-marker", ["marker.txt"], stored.map((entry) => entry.name));

    const point = await run.capture(source, "incident");
    const a = await forkTimed(point, "fork-a");
    const b = await forkTimed(point, "fork-b");
    // `first` is what each fork said before anything was asked of it. The process and its random id have to be the source's.
    for (const [name, { found, outbound }] of [["fork-a", a], ["fork-b", b]] as const) {
      check(`${name}-inherits-memory`, held, found.first);
      check(`${name}-inherits-disk`, marker, found.marker);
      check(`${name}-cannot-connect-out`, false, outbound?.connected ?? null);
    }

    const machines = await Promise.all([source, a.machine, b.machine].map((machine) => client.machine.get(machine)));
    const bootDisks = machines.map(({ devices }) => devices.find((device): device is BlockState => device.kind === "block" && device.boot)?.disk);
    const distinct = (ids: readonly unknown[]) => new Set(ids.filter((id) => id !== undefined)).size;
    check("machines-and-boot-disks-differ", { machines: 3, bootDisks: 3 }, { machines: distinct(machines.map(({ id }) => id)), bootDisks: distinct(bootDisks) });
    for (const [index, name] of ["source", "fork-a", "fork-b"].entries()) {
      const nets = machines[index]!.devices.filter((device): device is NetState => device.kind === "net");
      check(`${name}-egress-off`, [{ name: NET, egress: false }], nets.map(({ name: net, egress }) => ({ name: net, egress })));
    }

    const other = `changed by fork-a of ${runId}\n`;
    const changed = await ask(a.machine, "fork-a", "changed", { increment: 5, mark: other });
    check("fork-a-changes", { service: { ...held, counter: 12 }, marker: other }, { service: changed.service, marker: changed.marker });
    const sourceAfter = await ask(source, "source", "after-fork-a-changed");
    check("source-unchanged", { service: held, marker }, { service: sourceAfter.service, marker: sourceAfter.marker });
    const bAfter = await ask(b.machine, "fork-b", "after-fork-a-changed");
    check("fork-b-unchanged", { service: held, marker }, { service: bAfter.service, marker: bAfter.marker });
  } catch (caught) {
    error = messageOf(caught);
    emit("run.failed", { message: error });
  } finally {
    const started = performance.now();
    cleanup = await run.cleanup().catch((caught: unknown) => ({ removed: [], left: [{ id: "unknown", why: messageOf(caught) }] }));
    timed({ operation: "cleanup", ms: Math.round((performance.now() - started) * 10) / 10 });
    emit("cleanup.finished", cleanup);
    error ??= tape.problem();
  }

  return {
    schema: "forklab.smoke/1",
    run: { id: runId, label: `${RUN_LABEL}=${runId}`, startedAt, finishedAt: new Date().toISOString() },
    client: { apiSha256: connection.apiSha256, sdk: sdkVersion, node: process.version, platform: `${process.platform}-${process.arch}`, codeSha256: CODE_SHA256 },
    cluster: { build: connection.build, live: connection.live },
    image,
    imageDigest,
    proofs: proofsFrom(checks),
    checks,
    probes,
    timings,
    resources,
    cleanup,
    error,
    outcome: outcomeOf({ checks, cleanup, error }),
  };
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
    (found.outbound === null || typeof found.outbound?.connected === "boolean");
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
  for (const area of AREAS) {
    out.push(`  ${area.padEnd(9)}  ${body.proofs[area].toUpperCase()}`);
    for (const check of body.checks.filter((each) => each.proves === area && !each.pass)) {
      out.push(`             - ${check.id}: found ${JSON.stringify(check.actual)}, expected ${JSON.stringify(check.expected)}`);
    }
  }
  const inherited = body.probes.filter(({ moment }) => moment === "inherited");
  if (inherited.some(({ found }) => !found.pageCacheDropped)) {
    out.push("  Note: a fork's page cache could not be dropped, so its marker may have been read from inherited memory");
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
