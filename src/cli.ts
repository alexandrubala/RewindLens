#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadCandidates } from "./experiment/candidate.ts";
import { eventStream, jsonlFile, type EventSink } from "./experiment/events.ts";
import { digestOfBody, formatReport, seal, type Report } from "./experiment/report.ts";
import { runExperiment } from "./experiment/run.ts";
import { MockProvider } from "./providers/mock/mock-provider.ts";
import type { CleanupReceipt } from "./providers/provider.ts";
import { checkoutSubject } from "./subjects/checkout.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DATA = join(ROOT, ".forklab");

const EXIT = { ok: 0, nothingAccepted: 1, usage: 2, inconclusive: 3, leftovers: 4, mismatch: 5 } as const;

const HELP = `ForkLab: capture a broken program at its incident, fork it, and judge repairs side by side.

  node src/cli.ts run [options]       run the experiment and write a report
  node src/cli.ts verify <report>     check a report's digest, run it again and compare

Options for run
  --provider <name>     mock (default). virtax is refused until it has been tried on a cluster
  --parallel <n>        candidate branches at once, 1 to 16 (default 2)
  --timeout <ms>        longest time for one command in a branch (default 10000)
  --candidates <dir>    where the candidates are (default candidates/)
  --json                write events to standard output as JSON lines, and the summary to standard error

Exit codes
  0  conclusive, a repair was accepted     3  inconclusive
  1  conclusive, none was accepted         4  something could not be removed
  2  wrong usage                           5  verify found a difference`;

class UsageError extends Error {}

interface RunOptions {
  readonly candidates: string;
  readonly parallel: number;
  readonly timeoutMs: number;
  readonly sinks: readonly EventSink[];
}

async function execute(options: RunOptions): Promise<{ report: Report; cleanup: CleanupReceipt; directory: string }> {
  const candidates = await loadCandidates(options.candidates);
  const subject = await checkoutSubject();
  const started = new Date();
  const runId = `${started.toISOString().replaceAll(/[-:]|\.\d+/g, "")}-${randomUUID().slice(0, 8)}`;
  const directory = join(DATA, "runs", runId);
  await mkdir(directory, { recursive: true });

  const provider = await MockProvider.create(join(DATA, "sandboxes"));
  const log = jsonlFile(join(directory, "events.jsonl"));
  const stop = new AbortController();
  const onInterrupt = () => {
    console.error("\nStopping: running commands end first, then everything is removed.");
    stop.abort();
  };
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onInterrupt);
  try {
    const { body, cleanup } = await runExperiment({
      provider,
      subject,
      candidates,
      maxParallel: options.parallel,
      execTimeoutMs: options.timeoutMs,
      emit: eventStream({ runId, provider: provider.info }, [log.sink, ...options.sinks]),
      signal: stop.signal,
    });
    const report = seal(body, {
      id: runId,
      startedAt: started.toISOString(),
      durationMs: Date.now() - started.getTime(),
      maxParallel: options.parallel,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
    });
    await writeFile(join(directory, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    return { report, cleanup, directory };
  } finally {
    log.close();
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onInterrupt);
  }
}

async function run(args: string[]): Promise<number> {
  const { values } = parse(args, false);
  if (values.provider === "virtax") {
    throw new UsageError(
      "the virtax provider has not been tried on a cluster, so this version will not run it or report on it.\n" +
        "See src/providers/virtax/virtax-provider.ts and the next milestone in README.md. Use --provider mock.",
    );
  }
  if (values.provider !== "mock") throw new UsageError(`no such provider: ${values.provider}`);

  const { report, cleanup, directory } = await execute({
    candidates: resolve(values.candidates),
    parallel: wholeNumber("--parallel", values.parallel, 1, 16),
    timeoutMs: wholeNumber("--timeout", values.timeout, 100, 600_000),
    sinks: values.json ? [(event) => void process.stdout.write(`${JSON.stringify(event)}\n`)] : [],
  });
  const files = relative(process.cwd(), directory) || ".";
  const summary = `${formatReport(report)}\nReport     ${join(files, "report.json")}\nEvents     ${join(files, "events.jsonl")}`;
  if (values.json) console.error(summary);
  else console.log(summary);

  for (const { id, why } of cleanup.left) console.error(`NOT REMOVED  ${id}: ${why}`);
  if (cleanup.left.length > 0) return EXIT.leftovers;
  if (report.body.outcome === "inconclusive") return EXIT.inconclusive;
  return report.body.accepted.length > 0 ? EXIT.ok : EXIT.nothingAccepted;
}

async function verify(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, true);
  const [given, ...extra] = positionals;
  if (given === undefined || extra.length > 0) throw new UsageError("verify takes one report");
  const path = (await stat(given)).isDirectory() ? join(given, "report.json") : given;
  const old = JSON.parse(await readFile(path, "utf8")) as Report;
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
  const { report, directory } = await execute({
    candidates: resolve(values.candidates),
    parallel: wholeNumber("--parallel", values.parallel, 1, 16),
    timeoutMs: wholeNumber("--timeout", values.timeout, 100, 600_000),
    sinks: [],
  });
  console.log(`Report     ${join(relative(process.cwd(), directory) || ".", "report.json")}`);
  if (report.digest === old.digest) {
    console.log(`Reproduced a new run gives the same digest, ${report.digest}`);
    return EXIT.ok;
  }
  console.error(`DIFFERENT  the report has ${old.digest}\n           a new run has ${report.digest}`);
  for (const key of Object.keys(report.body) as (keyof Report["body"])[]) {
    if (JSON.stringify(report.body[key]) !== JSON.stringify(old.body[key])) console.error(`           they differ in ${key}`);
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
        parallel: { type: "string", default: "2" },
        timeout: { type: "string", default: "10000" },
        candidates: { type: "string", default: join(ROOT, "candidates") },
        json: { type: "boolean", default: false },
      },
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

function wholeNumber(name: string, value: string, least: number, most: number): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < least || number > most) throw new UsageError(`${name} takes a whole number from ${least} to ${most}`);
  return number;
}

async function main([command, ...args]: string[]): Promise<number> {
  if (command === "run") return await run(args);
  if (command === "verify") return await verify(args);
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    console.log(HELP);
    return EXIT.ok;
  }
  throw new UsageError(`no such command: ${command}`);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`forklab: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = error instanceof UsageError ? EXIT.usage : EXIT.inconclusive;
}
