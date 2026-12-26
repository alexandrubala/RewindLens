#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { diagnose, type DiagnosisOptions } from "./causal/diagnosis.ts";
import type { Lab } from "./causal/lab.ts";
import { counterfactualTable, formatDiagnosis, isIntact, sealDiagnosis, type DiagnosisReport } from "./causal/report.ts";
import { MOST_CONCURRENT, MOST_EVENTS_EXACT } from "./causal/search.ts";
import type { Trace } from "./causal/trace.ts";
import { redact } from "./core/redact.ts";
import { UsageError } from "./core/usage-error.ts";
import { loadCandidates } from "./experiment/candidate.ts";
import { eventStream, jsonlFile, type Emit, type EventSink } from "./experiment/events.ts";
import { digestOfBody, formatReport, seal, type Report, type RunInfo } from "./experiment/report.ts";
import { runExperiment } from "./experiment/run.ts";
import { incidentIds, incidentOf } from "./incidents/index.ts";
import { readTrace, tracePath } from "./incidents/incident.ts";
import { DEFAULT_IMAGE, settingsFrom } from "./live/settings.ts";
import { MockLab } from "./providers/mock/mock-lab.ts";
import { MockProvider } from "./providers/mock/mock-provider.ts";
import type { CleanupReceipt, ForkProvider } from "./providers/provider.ts";
import type { VirtaxProviderOptions } from "./providers/virtax/virtax-provider.ts";
import { checkoutSubject } from "./subjects/checkout.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DATA = join(ROOT, ".forklab");

const EXIT = { ok: 0, nothingAccepted: 1, checkFailed: 1, usage: 2, inconclusive: 3, leftovers: 4, mismatch: 5 } as const;

const HELP = `RewindLens (working name; ForkLab in paths and labels): capture a running program before its incident, replay parts
of what happened next on forks of that moment, and find out which events the failure needs.

  node src/cli.ts diagnose [options]       find the events a failure needs, and try repairs on the captured state
  node src/cli.ts run [options]            judge three repairs of a broken shop side by side, and write a report
  node src/cli.ts verify <report>          check a report's digest, run it again on mock and compare
  node src/cli.ts smoke --live [options]   on a real Virtax cluster: show that forks carry RAM and disk

Options for diagnose
  --incident <name>     ${incidentIds.join(" or ")} (default ${incidentIds[0]})
  --trace <file>        a recorded trace of your own for that application (default the incident's own)
  --seed <n>            who goes first when an event wakes several tasks (default the trace's own)
  --exact               also replay every shorter trace, shortest first, for up to ${MOST_EVENTS_EXACT} events
  --budget <n>          most replays the search may make (default 400)
  --time <ms>           longest time for the search, checked before each replay (default 600000)

Options for diagnose and run
  --provider <name>     mock (default) or virtax
  --proof <file>        with virtax: the smoke.json of a smoke test that passed on this cluster within 24 hours
  --parallel <n>        branches at once, 1 to ${MOST_CONCURRENT} for diagnose and 1 to 16 for run (default 2)
  --candidates <dir>    for run: where the candidates are (default candidates/)

Options for smoke
  --live                required. The test makes three microVMs on the cluster, and removes them

Options for all of them
  --timeout <ms>        longest time for one command in a machine (default 10000 for run, 60000 for smoke and diagnose)
  --wait <ms>           with a cluster: longest wait for one machine, disk or point (default 120000)
  --image <reference>   with a cluster: an OCI image with Node 22 (default ${DEFAULT_IMAGE})
  --json                write events to standard output as JSON lines, and the summary to standard error

A cluster is reached through VIRTAX_API and VIRTAX_API_KEY from the environment, and in no other way.

Exit codes
  0  diagnosed; or conclusive, a repair was accepted; or the smoke test passed
  1  the trace does not give the failure; or conclusive, none was accepted; or a check of the smoke test failed
  2  refused, and nothing was done          4  something could not be removed
  3  inconclusive, or ended early           5  verify found a difference`;

interface RunOptions {
  readonly candidates: string;
  readonly parallel: number;
  readonly timeoutMs: number;
  readonly json: boolean;
}

interface Opened<Made> {
  readonly provider: Made;
  readonly live?: NonNullable<RunInfo["live"]>;
  readonly close?: () => Promise<void>;
}

/** What a provider is opened with. `emit` works from the first machine on, and not before. */
interface Opening {
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly emit: Emit;
}

/** Said before anything is made, so that a run that is killed can still be cleaned up by hand. */
const announce = (build: string, runId: string) => console.error(`Build ${build} answers. Everything this run makes is labelled forklab-run=${runId}`);

const newRunId = () => `${new Date().toISOString().replaceAll(/[-:]|\.\d+/g, "")}-${randomUUID().slice(0, 8)}`;

/** Nothing leaves this process with the key in it, whatever an error message or a cluster may repeat. */
const clean = <Value>(value: Value): Value => redact(value, process.env["VIRTAX_API_KEY"]);

const toStdout: EventSink = (event) => void process.stdout.write(`${JSON.stringify(clean(event))}\n`);

/** Turns the first Ctrl-C into a request to stop, so that what was made is removed. */
async function interruptible<Result>(work: (signal: AbortSignal) => Promise<Result>): Promise<Result> {
  const stop = new AbortController();
  const onInterrupt = () => {
    console.error("\nStopping: running commands end first, then everything is removed.");
    stop.abort(new Error("the run was stopped"));
  };
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onInterrupt);
  try {
    return await work(stop.signal);
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onInterrupt);
  }
}

async function execute(
  options: RunOptions,
  open: (opening: Opening) => Promise<Opened<ForkProvider>>,
): Promise<{ report: Report; cleanup: CleanupReceipt; directory: string }> {
  const candidates = await loadCandidates(options.candidates);
  const subject = await checkoutSubject();
  const started = new Date();
  const runId = newRunId();
  return await interruptible(async (signal) => {
    let stream: Emit | undefined;
    const { provider, live, close } = await open({ runId, signal, emit: (...event) => stream?.(...event) });
    const directory = join(DATA, "runs", runId);
    await mkdir(directory, { recursive: true });
    const log = jsonlFile(join(directory, "events.jsonl"));
    try {
      stream = eventStream({ runId, provider: provider.info }, [(event) => log.sink(clean(event)), ...(options.json ? [toStdout] : [])]);
      const { body, cleanup } = await runExperiment({
        provider,
        subject,
        candidates,
        maxParallel: options.parallel,
        execTimeoutMs: options.timeoutMs,
        emit: stream,
        signal,
      });
      const report = seal(clean(body), {
        id: runId,
        startedAt: started.toISOString(),
        durationMs: Date.now() - started.getTime(),
        maxParallel: options.parallel,
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
        ...(live === undefined ? {} : { live }),
      });
      await writeFile(join(directory, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
      return { report, cleanup, directory };
    } finally {
      log.close();
      await close?.();
    }
  });
}

const openMock = async (): Promise<Opened<ForkProvider>> => ({ provider: await MockProvider.create(join(DATA, "sandboxes")) });

/** The SDK is loaded only here, so that everything on MOCK runs without it. */
async function loadLive() {
  try {
    const [connection, proof, smoke, provider, lab] = await Promise.all([
      import("./live/connection.ts"),
      import("./live/proof.ts"),
      import("./live/smoke.ts"),
      import("./providers/virtax/virtax-provider.ts"),
      import("./providers/virtax/virtax-lab.ts"),
    ]);
    return { ...connection, ...proof, ...smoke, ...provider, ...lab };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
    throw new UsageError("the Virtax SDK is not installed. Run: npm ci");
  }
}

/**
 * Opens the way to a cluster only for a run that a passed smoke test vouches for. Everything that can be refused
 * without the cluster is refused before a connection is made.
 */
async function openVirtax<Made>(
  proofPath: string | undefined,
  image: string,
  waitMs: number,
  make: (live: Awaited<ReturnType<typeof loadLive>>, options: VirtaxProviderOptions) => Made,
): Promise<(opening: Opening) => Promise<Opened<Made>>> {
  if (proofPath === undefined) {
    throw new UsageError(
      "the virtax provider has not been tried on a cluster, as far as this command can tell. Show it that forks carry\n" +
        "memory there: run `node src/cli.ts smoke --live`, then give the file it writes with --proof <smoke.json>.",
    );
  }
  const settings = settingsFrom(process.env);
  const live = await loadLive();
  const proof = live.acceptProof(await readJson(proofPath), { apiSha256: settings.apiSha256, image, now: new Date() });
  return async ({ runId, signal, emit }) => {
    const { client, build } = await live.openCluster(settings);
    try {
      live.sameBuild(proof, build);
      announce(build, runId);
      const provider = make(live, {
        client,
        cluster: "real",
        memoryProven: true,
        image,
        runId,
        waitMs,
        signal,
        observe: {
          created: (resource) => emit("resource.created", { ...resource, label: `forklab-run=${runId}` }),
          timed: (timing) => emit("operation.timed", timing),
          image: (resolved) => emit("image.resolved", resolved),
          waiting: (machine, why) => emit("machine.waiting", { machine, why }),
        },
      });
      const { digest, finishedAt } = proof;
      return {
        provider,
        live: { build, apiSha256: settings.apiSha256, memoryProof: { runId: proof.runId, digest, finishedAt } },
        close: () => client.close(),
      };
    } catch (error) {
      await client.close();
      throw error;
    }
  };
}

async function run(args: string[]): Promise<number> {
  const { values } = parse(args, false);
  const options = runOptions(values);
  if (values.live) throw new UsageError("--live belongs to smoke. For run, give --provider virtax and --proof");
  const waitMs = wholeNumber("--wait", values.wait, 1000, 3_600_000);
  let open: (opening: Opening) => Promise<Opened<ForkProvider>>;
  if (values.provider === "virtax") open = await openVirtax(values.proof, values.image, waitMs, (live, made) => new live.VirtaxProvider(made));
  else if (values.provider !== "mock") throw new UsageError(`no such provider: ${values.provider}`);
  else if (values.proof !== undefined) throw new UsageError("--proof goes with --provider virtax");
  else open = openMock;

  const { report, cleanup, directory } = await execute(options, open);
  print(values.json, [formatReport(report), `Report     ${fromHere(directory, "report.json")}`, `Events     ${fromHere(directory, "events.jsonl")}`]);
  if (reportLeftovers(cleanup)) return EXIT.leftovers;
  if (report.body.outcome === "inconclusive") return EXIT.inconclusive;
  return report.body.accepted.length > 0 ? EXIT.ok : EXIT.nothingAccepted;
}

type DiagnosisSettings = Pick<DiagnosisOptions, "concurrency" | "maxRuns" | "maxMs" | "execTimeoutMs" | "exact"> & { readonly json: boolean };

async function executeDiagnosis(
  trace: Trace,
  settings: DiagnosisSettings,
  open: (opening: Opening) => Promise<Opened<Lab>>,
): Promise<{ report: DiagnosisReport; directory: string }> {
  const incident = incidentOf(trace.incident);
  const started = new Date();
  const runId = newRunId();
  return await interruptible(async (signal) => {
    let stream: Emit | undefined;
    const { provider: lab, live, close } = await open({ runId, signal, emit: (...event) => stream?.(...event) });
    const directory = join(DATA, "diagnoses", runId);
    await mkdir(directory, { recursive: true });
    const log = jsonlFile(join(directory, "events.jsonl"));
    try {
      stream = eventStream({ runId, provider: lab.info }, [(event) => log.sink(clean(event)), ...(settings.json ? [toStdout] : [])]);
      const { json: _json, ...limits } = settings;
      const { body, evidence } = await diagnose({ lab, incident, trace, emit: stream, signal, ...limits });
      const info: RunInfo = {
        id: runId,
        startedAt: started.toISOString(),
        durationMs: Date.now() - started.getTime(),
        maxParallel: settings.concurrency,
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
        ...(live === undefined ? {} : { live }),
      };
      const report = sealDiagnosis(info, clean(body), clean(evidence));
      await writeFile(join(directory, "diagnosis.json"), `${JSON.stringify(report, null, 2)}\n`);
      await writeFile(join(directory, "counterfactuals.md"), counterfactualTable(report));
      return { report, directory };
    } finally {
      log.close();
      await close?.();
    }
  });
}

const openMockLab = async (): Promise<Opened<Lab>> => ({ provider: new MockLab() });

async function diagnoseCommand(args: string[]): Promise<number> {
  const { values } = parse(args, false);
  if (values.live) throw new UsageError("--live belongs to smoke. For diagnose, give --provider virtax and --proof");
  const recorded = readTrace(values.trace ?? tracePath(incidentOf(values.incident ?? incidentIds[0]!).id));
  if (values.incident !== undefined && recorded.incident !== values.incident) throw new UsageError(`${values.trace} is a trace of ${recorded.incident}, not of ${values.incident}`);
  incidentOf(recorded.incident);
  const trace = values.seed === undefined ? recorded : { ...recorded, seed: wholeNumber("--seed", values.seed, 0, 2 ** 32 - 1) };
  if (values.exact && trace.events.length > MOST_EVENTS_EXACT) throw new UsageError(`--exact takes a trace of at most ${MOST_EVENTS_EXACT} events, and this one has ${trace.events.length}`);
  const settings: DiagnosisSettings = {
    concurrency: wholeNumber("--parallel", values.parallel, 1, MOST_CONCURRENT),
    maxRuns: wholeNumber("--budget", values.budget, 1, 100_000),
    maxMs: wholeNumber("--time", values.time, 100, 86_400_000),
    execTimeoutMs: wholeNumber("--timeout", values.timeout ?? "60000", 100, 600_000),
    exact: values.exact,
    json: values.json,
  };
  const waitMs = wholeNumber("--wait", values.wait, 1000, 3_600_000);
  let open: (opening: Opening) => Promise<Opened<Lab>>;
  if (values.provider === "virtax") open = await openVirtax(values.proof, values.image, waitMs, (live, made): Lab => new live.VirtaxLab(made));
  else if (values.provider !== "mock") throw new UsageError(`no such provider: ${values.provider}`);
  else if (values.proof !== undefined) throw new UsageError("--proof goes with --provider virtax");
  else open = openMockLab;

  const { report, directory } = await executeDiagnosis(trace, settings, open);
  print(values.json, [
    formatDiagnosis(report),
    `Report       ${fromHere(directory, "diagnosis.json")}`,
    `Replays      ${fromHere(directory, "counterfactuals.md")}`,
    `Events       ${fromHere(directory, "events.jsonl")}`,
  ]);
  if (reportLeftovers(report.evidence.cleanup)) return EXIT.leftovers;
  return { diagnosed: EXIT.ok, "not-reproduced": EXIT.nothingAccepted, inconclusive: EXIT.inconclusive }[report.body.outcome];
}

async function smoke(args: string[]): Promise<number> {
  const { values } = parse(args, false);
  if (!values.live) throw new UsageError("this makes three microVMs on the cluster at VIRTAX_API, and removes them. Add --live to do so");
  if (values.provider !== "mock" || values.proof !== undefined) throw new UsageError("smoke takes neither --provider nor --proof");
  const waitMs = wholeNumber("--wait", values.wait, 1000, 3_600_000);
  const execTimeoutMs = wholeNumber("--timeout", values.timeout ?? "60000", 100, 600_000);
  const settings = settingsFrom(process.env);
  const live = await loadLive();
  const runId = newRunId();
  return await interruptible(async (signal) => {
    const connection = await live.openCluster(settings);
    const directory = join(DATA, "live", runId);
    await mkdir(directory, { recursive: true });
    const log = jsonlFile(join(directory, "events.jsonl"));
    try {
      announce(connection.build, runId);
      const info = { kind: "virtax", label: "Virtax cluster", live: connection.live, capturesMemory: false } as const;
      const emit = eventStream({ runId, provider: info }, [(event) => log.sink(clean(event)), ...(values.json ? [toStdout] : [])]);
      const evidence = live.sealSmoke(clean(await live.runSmoke({ connection, runId, image: values.image, emit, waitMs, execTimeoutMs, signal })));
      emit("smoke.finished", { outcome: evidence.body.outcome, digest: evidence.digest });
      await writeFile(join(directory, "smoke.json"), `${JSON.stringify(evidence, null, 2)}\n`);
      print(values.json, [live.formatSmoke(evidence), `Evidence   ${fromHere(directory, "smoke.json")}`, `Events     ${fromHere(directory, "events.jsonl")}`]);
      if (reportLeftovers(evidence.body.cleanup)) return EXIT.leftovers;
      if (evidence.body.outcome === "passed") return EXIT.ok;
      return evidence.body.checks.some((check) => !check.pass) ? EXIT.checkFailed : EXIT.inconclusive;
    } finally {
      log.close();
      await connection.client.close();
    }
  });
}

async function verify(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, true);
  const [given, ...extra] = positionals;
  if (given === undefined || extra.length > 0) throw new UsageError("verify takes one report");
  const inDirectory = existsSync(join(given, "diagnosis.json")) ? "diagnosis.json" : "report.json";
  const path = (await stat(given)).isDirectory() ? join(given, inDirectory) : given;
  const old = (await readJson(path)) as Report | DiagnosisReport;
  if (isDiagnosis(old)) return await verifyDiagnosis(old, values.parallel);
  if (old.body?.schema !== "forklab.report/1") throw new UsageError(`${path} is not a ForkLab report`);

  if (digestOfBody(old.body) !== old.digest) {
    console.error("CHANGED    the report's body no longer matches its digest");
    return EXIT.mismatch;
  }
  console.log("Intact     the body matches its digest");
  if (old.body.provider.kind !== "mock") {
    console.error(`NOT RERUN  only mock runs can be run again here, and this one is ${old.body.provider.label}`);
    return EXIT.inconclusive;
  }
  const { report, directory } = await execute({ ...runOptions(values), json: false }, openMock);
  console.log(`Report     ${fromHere(directory, "report.json")}`);
  return compare(old, report);
}

const isDiagnosis = (report: Report | DiagnosisReport): report is DiagnosisReport => report.body?.schema === "rewind.diagnosis/1";

async function verifyDiagnosis(old: DiagnosisReport, parallel: string): Promise<number> {
  if (!isIntact(old)) {
    console.error("CHANGED    the diagnosis no longer matches its digests");
    return EXIT.mismatch;
  }
  console.log("Intact     conclusions and evidence match their digests");
  if (old.body.provider.kind !== "mock") {
    console.error(`NOT RERUN  only mock runs can be run again here, and this one is ${old.body.provider.label}`);
    return EXIT.inconclusive;
  }
  const { maxRuns, maxMs, exact } = old.body.settings;
  const concurrency = wholeNumber("--parallel", parallel, 1, MOST_CONCURRENT);
  const { report, directory } = await executeDiagnosis(old.body.trace, { concurrency, maxRuns, maxMs, exact, execTimeoutMs: 60_000, json: false }, openMockLab);
  console.log(`Report     ${fromHere(directory, "diagnosis.json")}`);
  return compare(old, report);
}

/** Compares conclusions only. Times, ids and processes differ each time. */
function compare<Body extends object>(old: { digest: string; body: Body }, now: { digest: string; body: Body }): number {
  if (now.digest === old.digest) {
    console.log(`Reproduced a new run gives the same digest, ${now.digest}`);
    return EXIT.ok;
  }
  console.error(`DIFFERENT  the report has ${old.digest}\n           a new run has ${now.digest}`);
  for (const key of Object.keys(now.body) as (keyof Body)[]) {
    if (JSON.stringify(now.body[key]) !== JSON.stringify(old.body[key])) console.error(`           they differ in ${String(key)}`);
  }
  return EXIT.mismatch;
}

function parse(args: string[], allowPositionals: boolean) {
  try {
    return parseArgs({
      args,
      allowPositionals,
      options: {
        provider: { type: "string", default: "mock" },
        proof: { type: "string" },
        incident: { type: "string" },
        trace: { type: "string" },
        seed: { type: "string" },
        exact: { type: "boolean", default: false },
        budget: { type: "string", default: "400" },
        time: { type: "string", default: "600000" },
        parallel: { type: "string", default: "2" },
        timeout: { type: "string" },
        wait: { type: "string", default: "120000" },
        image: { type: "string", default: DEFAULT_IMAGE },
        candidates: { type: "string", default: join(ROOT, "candidates") },
        live: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

function runOptions(values: ReturnType<typeof parse>["values"]): RunOptions {
  return {
    candidates: resolve(values.candidates),
    parallel: wholeNumber("--parallel", values.parallel, 1, 16),
    timeoutMs: wholeNumber("--timeout", values.timeout ?? "10000", 100, 600_000),
    json: values.json,
  };
}

function wholeNumber(name: string, value: string, least: number, most: number): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < least || number > most) throw new UsageError(`${name} takes a whole number from ${least} to ${most}`);
  return number;
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new UsageError(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const fromHere = (directory: string, file: string) => join(relative(process.cwd(), directory) || ".", file);

function print(json: boolean, lines: string[]): void {
  const text = clean(lines.join("\n"));
  if (json) console.error(text);
  else console.log(text);
}

function reportLeftovers({ left }: CleanupReceipt): boolean {
  for (const { id, why } of left) console.error(clean(`NOT REMOVED  ${id}: ${why}`));
  return left.length > 0;
}

async function main([command, ...args]: string[]): Promise<number> {
  if (command === "run") return await run(args);
  if (command === "diagnose") return await diagnoseCommand(args);
  if (command === "verify") return await verify(args);
  if (command === "smoke") return await smoke(args);
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    console.log(HELP);
    return EXIT.ok;
  }
  throw new UsageError(`no such command: ${command}`);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(clean(`forklab: ${error instanceof Error ? error.message : String(error)}`));
  process.exitCode = error instanceof UsageError ? EXIT.usage : EXIT.inconclusive;
}
// All is cleaned up and closed by now. A connection the SDK is still trying to open, as to an address behind a firewall,
// would keep the process for another minute. The output is let out first, however slowly it is read.
process.stdout.write("", () => process.stderr.write("", () => setTimeout(() => process.exit(), 1000).unref()));
