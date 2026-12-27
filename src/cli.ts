#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { basename, join, relative, resolve } from "node:path";
import { benchmark, overtimeOf, type BenchmarkOptions, type LabSource } from "./benchmark/benchmark.ts";
import { preparedBenchmark, type PreparedSource } from "./benchmark/prepared.ts";
import { followsFromPrepared, formatPrepared, type PreparedBenchmarkReport } from "./benchmark/prepared-report.ts";
import { followsFromSamples, formatBenchmark, isIntactBenchmark, sealBenchmark, type BenchmarkReport } from "./benchmark/report.ts";
import { MEDIAN_FROM, P95_FROM } from "./benchmark/statistics.ts";
import { brokenPairs } from "./benchmark/summary.ts";
import { diagnose, type DiagnosisOptions } from "./causal/diagnosis.ts";
import { adapterOf } from "./causal/adapter.ts";
import { compareDiagnoses } from "./causal/compare.ts";
import type { Lab } from "./causal/lab.ts";
import { counterfactualTable, formatDiagnosis, isIntact, sealDiagnosis, type DiagnosisReport } from "./causal/report.ts";
import { formatReproduction, isReproduced, REPRODUCTION_REPLAYS } from "./causal/reproduction.ts";
import { recount, type Recount } from "./causal/recount.ts";
import { CONFIRMATIONS, MOST_CONCURRENT, MOST_EVENTS_EXACT } from "./causal/search.ts";
import { parseTrace, type Trace } from "./causal/trace.ts";
import { MOST_BYTES, parseJson, readJsonFile, readNamed, textOf } from "./core/read-file.ts";
import { dataDirectory, inDirectory, privateDirectory, writePrivate } from "./core/private-files.ts";
import { Deadline } from "./core/deadline.ts";
import { isCommand, onlyThese, parseOptions, type Command, type Values } from "./core/options.ts";
import { redact, withoutAddress } from "./core/redact.ts";
import { withoutForms } from "./core/secrets.ts";
import { interruptible, outliveReaders } from "./core/interruptible.ts";
import { writeNew } from "./core/write-all.ts";
import { newKeys, readPrivateKey, readTrustedKey } from "./core/signing.ts";
import { runtimeProblem } from "./core/runtime.ts";
import { formatStored, storedIn } from "./core/stored.ts";
import { UsageError } from "./core/usage-error.ts";
import { oneLine, visible } from "./core/visible.ts";
import { release } from "./evidence/publication.ts";
import { loadCandidates } from "./experiment/candidate.ts";
import { eventView } from "./experiment/event-view.ts";
import { eventStream, onTape, type Emit, type EventSink, type ForkLabEvent } from "./experiment/events.ts";
import { RAW_NAME, rawLog } from "./experiment/raw-log.ts";
import { digestOfBody, formatReport, seal, type Report, type RunInfo } from "./experiment/report.ts";
import { runExperiment } from "./experiment/run.ts";
import { incidentIds, incidentOf } from "./incidents/index.ts";
import { readTrace, tracePath, withTrace, type Incident } from "./incidents/incident.ts";
import { approval } from "./live/approved.ts";
import { formatInventory, preflight, type Contents, type Inventory, type Part } from "./live/capture-policy.ts";
import { contentsOf } from "./live/contents.ts";
import { apiSha256Of, DEFAULT_IMAGE, settingsFrom, warningOf, type Settings } from "./live/settings.ts";
import { CONTAINER_LABEL, ContainerLab, containersOf, LOCAL_GUEST_IMAGE, localImage } from "./providers/container/container-lab.ts";
import { formatLabelled, labelledOn, type Labelled } from "./providers/leftovers.ts";
import { MockLab } from "./providers/mock/mock-lab.ts";
import { MockProvider } from "./providers/mock/mock-provider.ts";
import type { CleanupReceipt, ForkProvider, ProviderInfo } from "./providers/provider.ts";
import { SIZES, USUAL_SIZE, type Room, type Size } from "./providers/virtax/capacity.ts";
import type { Copies, Journal } from "./providers/virtax/journal.ts";
import { formatStorage, StorageTally } from "./providers/virtax/storage-summary.ts";
import type { VirtaxLabOptions } from "./providers/virtax/virtax-lab.ts";
import { checkoutSubject } from "./subjects/checkout.ts";
import { readViewer, withReports } from "./viewer/viewer.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DATA = dataDirectory(process.env, ROOT);
/** The repairs that came with this repository. */
const OWN_CANDIDATES = join(ROOT, "candidates");

const EXIT = { ok: 0, nothingAccepted: 1, checkFailed: 1, usage: 2, inconclusive: 3, leftovers: 4, mismatch: 5 } as const;

/** The incident whose warm-up has a length to choose, so that is what the benchmark varies. */
const MEASURED = "payouts";

/** Replays that a search may make where nothing else is said. An exact one asks about every shorter trace, and each of them more than once. */
const BUDGET = { usual: 400, exact: 800 } as const;

/** Incidents that take more than Node in their machines. */
const NEEDS_MORE = incidentIds.filter((id) => adapterOf(incidentOf(id)).needs.length > 0).join(", ");

const HELP = `RewindLens captures a running program before its incident, replays parts of what happened next on forks of that moment,
and finds out which events the failure needs.

  node src/cli.ts diagnose [options]       find the events a failure needs, and try repairs on the captured state
  node src/cli.ts reproduce [options]      only show that the captured state is clean and that the recording fails from it, twice each
  node src/cli.ts benchmark [options]      time the same replays on forks and on machines started anew, in pairs
  node src/cli.ts run [options]            judge three repairs of a broken shop side by side, and write a report
  node src/cli.ts verify <report>          check a report's digests, run it again on mock and compare (a benchmark: check its figures)
  node src/cli.ts view <report> [<report>] write one HTML file that shows a diagnosis, a benchmark, or both
  node src/cli.ts publish <diagnosis>      write a copy of a diagnosis without the names of machines, processes and clusters.
                                           Words of your own in it have to be read first: --reviewed <digest of the draft>
  node src/cli.ts smoke --live [options]   on a real Virtax cluster: show that forks carry RAM and disk
  node src/cli.ts leftovers [options]      list what carries the label of any run, here in Docker or on a cluster. It removes nothing
  node src/cli.ts recover [<run>]          list the runs of this computer that ended without seeing all of theirs removed from a
                                           cluster, or show what is still there of one. It removes only what its plan names, and
                                           only for: --confirm <digest of that plan>. What had no answer stays open, unless you
                                           can show that it was never made: --not-made "<how you know>" beside it
                                           A run that was finished can be named too, since something of it can come late. What has its
                                           mark and is not in its journal stays, unless you say that it is of it: --adopt <id>,<id>
                                           With a second copy of the journals, one that lost lines comes back whole: --from-copy
                                           For another computer to do so when this one goes away: --hand-over <its name> --key <file>
                                           here, and there --take-over <file> --trust <public key>
  node src/cli.ts reconcile [options]      compare all runs of this computer with all that is on a cluster, once or every so often. It
                                           says what is left, came late, is overdue or is in no journal, and removes nothing
  node src/cli.ts reap [options]           go through the runs of this computer whose process is gone, once or every so often, and say what
                                           would be removed. Only with --remove it is, and only what the journal of such a run knows
  node src/cli.ts attest <smoke.json>      sign the evidence of a smoke test that passed, so that a run can know who made it:
                                           --key <private key> --out <file> [--once]. It asks no cluster for anything
  node src/cli.ts keygen <file>            make a key to sign with, and its public half beside it. No file is written over
  node src/cli.ts scan-image <archive>     look for secrets in every layer of an image that docker save wrote to a file here, also in what a
                                           later layer removed. It asks nobody, changes nothing, and lets no image into a cluster
  node src/cli.ts service <what> [options] jobs of several tenants on this computer, each with a token, limits and credits of its own.
                                           It says what it takes. It runs the incidents above on mock alone, and never on a cluster
  node src/cli.ts stored                   list how much earlier runs have stored on this computer. It removes nothing either

Options for diagnose, reproduce and benchmark
  --incident <name>     ${incidentIds.join(", ")} (default ${incidentIds[0]} for diagnose and ${MEASURED} for benchmark)
  --trace <file>        a recorded trace of your own for that application (default the incident's own), with mock or container.
                        A cluster is given the incident's own events, or some of them, and no other
  --seed <n>            who goes first when an event wakes several tasks (default the trace's own)
  --time <ms>           longest time for all of it (default 600000). It begins before the cluster is asked for anything.
                        When it is up nothing new is begun, every call that is under way is ended, and everything is removed, which
                        has a time of its own. For run too. Run and benchmark may finish what is under way, for up to a minute more

Options for diagnose
  --exact               also replay every shorter trace, shortest first, for up to ${MOST_EVENTS_EXACT} events. Each needs as many agreeing
                        replays as every other claim does. One whose replays disagree or give no answer leaves it open
                        whether a shorter trace would do: the exit code is then 3. The tests of the repairs, the same without
                        a repair and the fresh starts are confirmed in the same way. Without --exact each of those is one replay
  --confirmations <n>   agreeing replays behind every claim, each on a fork of its own, ${CONFIRMATIONS.least} to ${CONFIRMATIONS.most} (default ${CONFIRMATIONS.least}). They show that no
                        disagreement was seen in that many. They are no probability
  --budget <n>          most replays the search may make (default ${BUDGET.usual}, and ${BUDGET.exact} with --exact). What it finds with them is
                        the same at any --parallel

Options for benchmark
  --pairs <n>           how often each arm is measured, 1 to 200 (default ${MEDIAN_FROM}, the fewest that give a median; a p95 takes ${P95_FROM})
  --boot <kind>         image (default): the disk of every machine that boots is made from the image. pristine: it is a copy
                        of one disk that is prepared once, for both arms alike, and timed apart from them
  --pin                 with --boot pristine on a cluster: before the first pair, every worker keeps all of that disk on its own
                        disk. It takes room there, and is never done unless asked for. The report says so
  --compare-disk        with --boot pristine on a cluster: read all files of that disk before the first pair and after the last, by a
                        machine that boots a copy of it, and compare them. Otherwise only what the cluster says of the disk is looked at
  --workload <n,n,...>  how much the warm-up does, up to 6 lengths, for an incident where that can be chosen: ${MEASURED}

Options for diagnose, reproduce, benchmark and run
  --provider <name>     mock (default) or virtax, and for diagnose and reproduce also container: the machine image in Docker here
  --proof <file>        with virtax: the smoke.json of a smoke test that passed on this cluster within 24 hours
  --trust <file>        with virtax: the public key that has to have signed that proof, which is then the file that attest wrote. Without
                        it the proof is checked all the same, and nothing says who made it
  --parallel <n>        branches at once, 1 to ${MOST_CONCURRENT}, and 1 to 16 for run (default 2, and 1 for benchmark)
  --own-data            refused with virtax since version 6. A snapshot keeps all memory and disks, and nobody's word can take data out of it
                        again. A cluster is given the traces, repairs and candidates of this repository, each by the digest it was
                        read with, or a part of them. Anything else runs with mock or container. No data is made anonymous here
  --candidates <dir>    for run: where the candidates are (default candidates/)

Options for smoke
  --live                required. The test makes five microVMs on the cluster, and removes them

Options for leftovers
  --provider <name>     container (default) or virtax

Options for recover
  --key <file>          the private key of keygen, to sign what is handed over. For attest too, where --out names the new file and
                        --once makes it good for one run
  --trust <file>        the public key of whoever may hand over runs to this computer

Options for service
  --token <file>        the file with the token of the tenant who asks. A token on a command line could be read by everybody here
  --out <file>          where a new token is written, for you alone. --credits <n>: seconds of one processor that a new tenant has

Options for reap
  --remove              remove what would go. Everything else stays and is named: a run whose process may be going or was on another
                        computer, a journal with a line lost, two things of one name, and whatever has only a label or a date
  --most <n>            runs in one look, 1 to 100 (default 5). After a failure a run has its turn again later, an hour at the most

Options for reconcile and reap
  --every <s>           look again after this many seconds, 10 to 86400, until it is stopped. It stays in this terminal and installs nothing
  --times <n>           with --every: how many looks

Options for all that run something
  --timeout <ms>        longest time for one command in a machine (default 10000 for run, 60000 for the others)
  --wait <ms>           with a cluster: longest wait for one machine, disk or point (default 120000)
  --cpus <n>            with a cluster: processors of each machine that boots, 1 to ${SIZES.cpus.most} (default 1). A fork has those of the source
  --memory <MiB>        with a cluster: its memory, ${SIZES.memoryMiB.least} to ${SIZES.memoryMiB.most} (default 1024)
  --image <reference>   with container: an image that is already here. With a cluster: one of the two that are known here, by its digest
                        (default ${DEFAULT_IMAGE}).
                        ${NEEDS_MORE} needs PostgreSQL in it too: see guides/postgres-guest.md
  --own-image           refused with a cluster since version 6: it takes the two images that are known here by their digest, and no
                        other for anybody's word. What is in one that you have as an archive: scan-image
  --json                write events to standard output as JSON lines, and the summary to standard error
  --raw-log             also keep every event as it was, with whatever the application printed, in a file of its own that is for you
                        alone and ends at 16 MiB. The log and --json leave such words out, and say only how much there was

An option that would do nothing for a command is refused.

A cluster is reached through VIRTAX_API and VIRTAX_API_KEY from the environment, and in no other way. VIRTAX_API is https:// and
a name. A bare address is plain text, and takes VIRTAX_PLAINTEXT=loopback (this computer, or a tunnel's near end) or
VIRTAX_PLAINTEXT=private (a private network whose listeners may have the key). Reports and logs are
stored in .forklab beside this program, or in the directory that REWIND_DATA names, for you alone to read.
REWIND_JOURNAL_COPY names a directory on another device for a second copy of what a run writes down before it asks a cluster for
anything. If that copy cannot be written, nothing is asked for. Whether the two are lost together is for you to know.

Exit codes
  0  diagnosed; or reproduced; or measured; or conclusive, a repair was accepted; or the smoke test passed
  1  the trace does not give the failure; or conclusive, none was accepted; or a check of the smoke test failed; or
     scan-image found something to be read
  2  refused, and nothing was done          4  something could not be removed or may be there, or
                                             leftovers, recover, reconcile or reap found any
  3  inconclusive, or ended early, or       5  verify found a difference
     verify could not compare the two, or
     scan-image could not see all of it`;

interface RunOptions {
  readonly candidates: string;
  readonly parallel: number;
  readonly maxMs: number;
  readonly timeoutMs: number;
  readonly shown: Shown;
}

interface Opened<Made> {
  readonly provider: Made;
  /** What a snapshot of this run holds, where one is made on a cluster. */
  readonly inventory?: Inventory;
  /** What its workers said of themselves. */
  readonly room?: Room;
  readonly live?: NonNullable<RunInfo["live"]>;
  /** Asked at the end, since a cluster says what a reference stood for only when it makes a machine. */
  readonly image?: () => NonNullable<RunInfo["image"]>;
  /** Asked at the end as well. It is what the run was told of its disks on the way. */
  readonly storage?: () => NonNullable<RunInfo["storage"]>;
  readonly close?: () => Promise<void>;
}

/** What a provider is opened with. `emit` works from the first machine on, and not before. */
interface Opening {
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly emit: Emit;
  /** The end of all of it but the removal, and it began before anything was asked of a cluster. */
  readonly deadline: Deadline;
}

type Open<Made> = (opening: Opening) => Promise<Opened<Made>>;

/** The longest wait for one machine, disk or point where none is given. */
const WAIT_MS = "120000";

/** Said before anything is made, so that a run that is killed can still be cleaned up by hand. */
const announce = (build: string, runId: string) => warn(`Build ${build} answers. Everything this run makes is labelled forklab-run=${runId}\nShould it be killed: node src/cli.ts recover ${runId}`);

/** Everything that needs a cluster gets its settings here, so that nobody sends a key as plain text without having read that. */
function clusterSettings(): Settings {
  const settings = settingsFrom(process.env);
  const warning = warningOf(settings.transport);
  if (warning !== null) warn(warning);
  return settings;
}

const newRunId = () => `${new Date().toISOString().replaceAll(/[-:]|\.\d+/g, "")}-${randomUUID().slice(0, 8)}`;

/** Nothing leaves this process with the key or the cluster's address in it, whatever an error message or a cluster may repeat. */
const clean = <Value>(value: Value): Value => withoutAddress(redact(value, process.env["VIRTAX_API_KEY"]), process.env["VIRTAX_API"]);

/** All that is printed goes through these two. What comes from a report, a cluster, a file or an argument cannot steer the terminal, and nothing that looks like a secret is repeated there. */
const say = (text: string): void => console.log(visible(withoutForms(clean(text))));
const warn = (text: string): void => console.error(visible(withoutForms(clean(text))));

const toStdout: EventSink = (event) => void process.stdout.write(`${visible(JSON.stringify(event))}\n`);

/** What a run shows of itself while it goes on. */
interface Shown {
  readonly json: boolean;
  /** Also a file with every event as it was, whatever an application printed. */
  readonly raw: boolean;
}

/** The log and the terminal get what `eventView` lets through. The raw log is another file, and is there only when it was asked for. */
function sinksOf(log: EventSink, directory: string, { json, raw }: Shown): { readonly sinks: readonly EventSink[]; readonly close: () => void } {
  const kept = raw ? rawLog(join(directory, RAW_NAME), { problem: (why) => warn(oneLine(`RAW LOG    not whole: ${why}`)) }) : null;
  const all = [log, ...(json ? [toStdout] : [])];
  const seen: EventSink = (event) => {
    const view = clean(eventView(event));
    // Each of them gets it, also when the one before could not take it.
    const failed = all.flatMap((sink) => {
      try {
        sink(view);
        return [];
      } catch (error) {
        return [error];
      }
    });
    if (failed.length > 0) throw failed[0];
  };
  return { sinks: [...(kept === null ? [] : [(event: ForkLabEvent) => kept.write(clean(event))]), seen], close: () => kept?.close() };
}

/** What is under way when the time is up may be finished, and only so much longer. A diagnosis has no use for that, so it ends at once. */
const withOvertime = (maxMs: number) => () => new Deadline(maxMs, { overtimeMs: overtimeOf(maxMs) });

/** Opens a provider, and keeps a directory with every event of the run until `work` is done with it. */
async function recorded<Made extends { readonly info: ProviderInfo }, Result>(
  kind: "runs" | "diagnoses" | "benchmarks",
  open: Open<Made>,
  shown: Shown,
  begin: () => Deadline,
  work: (opened: Opened<Made>, opening: Opening, directory: string) => Promise<Result>,
): Promise<{ report: Result; directory: string }> {
  const runId = newRunId();
  return await interruptible(async (signal) => {
    let stream: Emit | undefined;
    const deadline = begin();
    try {
      const opened = await open({ runId, signal, deadline, emit: (...event) => stream?.(...event) });
      const directory = join(DATA, kind, runId);
      return await inDirectory(directory, () => opened.close?.(), async (log) => {
        const { sinks, close } = sinksOf(log.sink, directory, shown);
        try {
          stream = eventStream({ runId, provider: opened.provider.info }, sinks);
          if (opened.room !== undefined) stream("capacity.checked", opened.room);
          if (opened.inventory !== undefined) stream("capture.inventory", opened.inventory);
          return { report: await work(opened, { runId, signal, deadline, emit: stream }, directory), directory };
        } finally {
          close();
        }
      });
    } finally {
      deadline.stop();
    }
  });
}

const infoOf = (id: string, started: Date, maxParallel: number, { live, image, storage }: Pick<Opened<unknown>, "live" | "image" | "storage">): RunInfo => ({
  id,
  startedAt: started.toISOString(),
  durationMs: Date.now() - started.getTime(),
  maxParallel,
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  ...(image === undefined ? {} : { image: image() }),
  ...(live === undefined ? {} : { live }),
  ...(storage === undefined ? {} : { storage: storage() }),
});

/** The files of a run that could be written, each with the word that stands before it on the screen. */
type Saved = readonly { readonly label: string; readonly name: string }[];

/**
 * Writes the files of a run, and says so when it cannot. It does not throw: a full disk must not keep anybody from reading what
 * is still on a cluster. Whoever calls it ends with `inconclusive` then, whatever the report would have said.
 */
async function save(directory: string, files: readonly (Saved[number] & { readonly text: string })[]): Promise<{ readonly saved: Saved; readonly whole: boolean }> {
  const saved: Saved[number][] = [];
  for (const { label, name, text } of files) {
    try {
      await writePrivate(join(directory, name), text);
      saved.push({ label, name });
    } catch (error) {
      warn(oneLine(`NOT SAVED  ${name}: ${error instanceof Error ? error.message : String(error)}`));
    }
  }
  return { saved, whole: saved.length === files.length };
}

const storageOf = ({ run }: { readonly run: RunInfo }): string[] => (run.storage === undefined ? [] : formatStorage(run.storage));

const jsonOf = (report: object): string => `${JSON.stringify(clean(report), null, 2)}\n`;
const linesOf = (saved: Saved, directory: string): string[] => [...saved, { label: "Events", name: "events.jsonl" }, ...(existsSync(join(directory, RAW_NAME)) ? [{ label: "Raw log", name: RAW_NAME }] : [])].map(({ label, name }) => `${label.padEnd(12)} ${fromHere(directory, name)}`);

async function execute(options: RunOptions, open: Open<ForkProvider>): Promise<{ report: Report; cleanup: CleanupReceipt; directory: string } & Awaited<ReturnType<typeof save>>> {
  const candidates = await loadCandidates(options.candidates);
  const subject = await checkoutSubject();
  const started = new Date();
  const { report, directory } = await recorded("runs", open, options.shown, withOvertime(options.maxMs), async ({ provider, ...opened }, { runId, emit, signal, deadline }, into) => {
    const inTime = AbortSignal.any([signal, deadline.over]);
    const { body, cleanup } = await runExperiment({ provider, subject, candidates, maxParallel: options.parallel, execTimeoutMs: options.timeoutMs, emit, signal: inTime });
    const sealed = seal(clean(body), infoOf(runId, started, options.parallel, opened));
    return { report: sealed, cleanup, ...(await save(into, [{ label: "Report", name: "report.json", text: jsonOf(sealed) }])) };
  });
  return { ...report, directory };
}

const openMock = async (): Promise<Opened<ForkProvider>> => ({ provider: await MockProvider.create(await privateDirectory(join(DATA, "sandboxes"))) });

/** The SDK is loaded only here, so that everything on MOCK runs without it. */
async function loadLive() {
  try {
    const [connection, proof, attested, smoke, provider, lab, pristine, journal, recovery, calls, capacity, cutOff] = await Promise.all([
      import("./live/connection.ts"),
      import("./live/proof.ts"),
      import("./live/attested.ts"),
      import("./live/smoke.ts"),
      import("./providers/virtax/virtax-provider.ts"),
      import("./providers/virtax/virtax-lab.ts"),
      import("./providers/virtax/pristine-disk.ts"),
      import("./providers/virtax/journal.ts"),
      import("./providers/virtax/recovery.ts"),
      import("./providers/virtax/calls.ts"),
      import("./providers/virtax/capacity.ts"),
      import("./providers/virtax/cut-off.ts"),
    ]);
    const { RUN_LABEL } = await import("./providers/virtax/virtax-run.ts");
    return { ...connection, ...proof, ...attested, ...smoke, ...provider, ...lab, ...pristine, ...journal, ...recovery, ...calls, ...capacity, ...cutOff, RUN_LABEL };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
    throw new UsageError("the Virtax SDK is not installed. Run: npm ci");
  }
}

/** Where runs write down what they ask a cluster for. Apart from their reports, since it has to be there before anything else is. */
const JOURNALS = join(DATA, "journals");

/** Where every journal is written a second time, or null when nobody has named a place for it. One that is named and is none is refused. */
async function copiesHere(): Promise<Copies | null> {
  const { COPY_VARIABLE, copiesIn } = await import("./providers/virtax/copies.ts");
  const directory = process.env[COPY_VARIABLE]?.trim();
  return directory ? copiesIn(directory, await privateDirectory(JOURNALS)) : null;
}

/** Opens the journal of a run. It has to be there before the first machine is, and its copy as well. */
const openJournal = async ({ fileJournal, thisProcess }: Awaited<ReturnType<typeof loadLive>>, runId: string, { apiSha256, build }: { apiSha256: string; build: string }): Promise<Journal> =>
  fileJournal(join(await privateDirectory(JOURNALS), `${runId}.jsonl`), { run: runId, apiSha256, build, process: thisProcess() }, await copiesHere());

/** Whether a journal of this process ended with something open. Then the exit code says so, whatever became of the run besides. */
let unfinished = false;

function endJournal(journal: Journal, runId: string): void {
  const open = journal.end();
  const problem = journal.problem();
  if (open.length === 0 && problem === null) return;
  unfinished = true;
  const what = open.length > 0 ? `${open.length} of what this run asked for may still be on the cluster` : `the journal of this run could not be written to the end: ${problem}`;
  warn(oneLine(`NOT FINISHED  ${what}. To see it: node src/cli.ts recover ${runId}`));
}

/**
 * Opens the way to a cluster only for a run that a passed smoke test vouches for. Everything that can be refused
 * without the cluster is refused before a connection is made.
 */
interface Asked {
  readonly proof: string | undefined;
  /** The public key that has to have signed the proof. Without one, an unsigned proof is taken, and said to be that. */
  readonly trust: string | undefined;
  readonly image: string;
  readonly waitMs: number;
  readonly contents: Contents;
  readonly ownData: boolean | undefined;
  readonly ownImage: boolean | undefined;
  readonly size: Size;
  /** The most machines that this run has at once. */
  readonly machines: number;
}

async function openVirtax<Made>(
  { proof: proofPath, trust, image, waitMs, contents, ownData, ownImage, size, machines }: Asked,
  make: (live: Awaited<ReturnType<typeof loadLive>>, options: VirtaxLabOptions, rest: { emit: Emit }) => Made,
): Promise<Open<Made>> {
  if (proofPath === undefined) {
    throw new UsageError(
      "the virtax provider has not been tried on a cluster, as far as this command can tell. Show it that forks carry\n" +
        "memory there: run `node src/cli.ts smoke --live`, then give the file it writes with --proof <smoke.json>.",
    );
  }
  const settings = clusterSettings();
  const inventory = preflight(contents, image, { ownData, ownImage, key: settings.apiKey });
  const live = await loadLive();
  const given = readReport(proofPath);
  const wanted = { apiSha256: settings.apiSha256, image, now: new Date() };
  if (trust === undefined && live.looksAttested(given)) throw new UsageError("this proof is signed. Say whose key you believe: --trust <their public key>");
  const signedProof = trust === undefined ? null : live.acceptAttested(given, { ...wanted, trusted: readTrustedKey(resolve(trust)), audience: live.OPERATOR });
  const evidence = live.looksAttested(given) ? given.evidence : given;
  const proof = signedProof ?? live.acceptProof(evidence, wanted);
  if (signedProof === null) warn("NOT SIGNED the proof was checked, and nothing says who made it. Whoever can write that file can write one that passes. To know: attest, and --trust");
  return async ({ runId, signal, emit, deadline }) => {
    const { client, build } = await live.openCluster(settings);
    let digest: string | null = null;
    let journal: Journal | undefined;
    try {
      live.sameBuild(proof, build);
      const kept = (journal = await openJournal(live, runId, { apiSha256: settings.apiSha256, build }));
      const calls = new live.Calls({ callMs: live.CALL_MS, retryMs: live.CALL_MS, signal, until: deadline });
      const room = await live.roomFor(client, calls, size, machines);
      if (room.impossible !== null) throw new UsageError(`${room.impossible}. Nothing was made`);
      // The last thing before something is made, so that nothing that is refused uses it up.
      if (signedProof !== null && signedProof.once !== null) (await import("./live/used-proofs.ts")).useOnce(join(await privateDirectory(join(DATA, "proofs")), "used.db"), signedProof.once);
      announce(build, runId);
      if (room.tight !== null) warn(oneLine(`TIGHT      ${room.tight}. The cluster keeps no room free for a run, so machines may have to wait or be refused`));
      warn(formatInventory(inventory));
      warn(oneLine(live.formatHostBoundary(await live.hostServicesOn(client, calls))));
      const tally = new StorageTally();
      const provider = make(live, {
        secrets: [settings.apiKey],
        approval,
        size,
        maxMachines: machines,
        expires: inventory.expires,
        client,
        cluster: "real",
        memoryProven: true,
        provenDigest: live.provenDigest(evidence),
        image,
        runId,
        waitMs,
        signal,
        until: deadline,
        journal,
        observe: {
          created: (resource) => emit("resource.created", { ...resource, label: `forklab-run=${runId}` }),
          timed: (timing) => (tally.timed(timing), emit("operation.timed", timing)),
          image: (resolved) => {
            digest = resolved.digest;
            emit("image.resolved", resolved);
          },
          waiting: (machine, why) => emit("machine.waiting", { machine, why }),
          call: (record) => emit("call.problem", record),
          attempt: (record) => emit("call.attempt", record),
          storage: (seen) => (tally.seen(seen), emit("storage.seen", seen)),
        },
      }, { emit });
      return {
        provider,
        inventory,
        room,
        live: { build, apiSha256: settings.apiSha256, transport: settings.transport, data: inventory.data, image: inventory.image, machines: { ...size, atOnce: machines }, memoryProof: { runId: proof.runId, digest: proof.digest, finishedAt: proof.finishedAt, ...(signedProof === null ? {} : { signedBy: signedProof.signedBy }) } },
        image: () => ({ reference: image, digest }),
        storage: () => tally.summary(),
        close: async () => {
          endJournal(kept, runId);
          await client.close();
        },
      };
    } catch (error) {
      if (journal !== undefined) endJournal(journal, runId);
      await client.close();
      throw error;
    }
  };
}

async function run(args: string[]): Promise<number> {
  const { values } = parseOptions("run", args);
  const options = runOptions(values);
  const open = await opener<ForkProvider>(values, null, () => contentsOfRun(options.candidates), openMock, (live, made) => new live.VirtaxProvider(made), options.parallel + 1);
  const { report, cleanup, directory, saved, whole } = await execute(options, open);
  print(values.json, [formatReport(report), ...storageOf(report), ...linesOf(saved, directory)]);
  if (reportLeftovers(cleanup)) return EXIT.leftovers;
  if (!whole || report.body.outcome === "inconclusive") return EXIT.inconclusive;
  return report.body.accepted.length > 0 ? EXIT.ok : EXIT.nothingAccepted;
}

type DiagnosisSettings = Pick<DiagnosisOptions, "concurrency" | "maxRuns" | "maxMs" | "execTimeoutMs" | "exact" | "confirmRuns" | "confidence"> & { readonly shown: Shown };

async function executeDiagnosis(incident: Incident, trace: Trace, { shown, ...limits }: DiagnosisSettings, open: Open<Lab>): Promise<{ report: DiagnosisReport; directory: string } & Awaited<ReturnType<typeof save>>> {
  const started = new Date();
  const { report: made, directory } = await recorded("diagnoses", open, shown, () => new Deadline(limits.maxMs), async ({ provider: lab, ...opened }, { runId, emit, signal, deadline }, into) => {
    const { body, evidence } = await diagnose({ lab, incident, trace, emit, signal, within: deadline, ...limits });
    const report = sealDiagnosis(infoOf(runId, started, limits.concurrency, opened), clean(body), clean(evidence));
    const files = await save(into, [{ label: "Report", name: "diagnosis.json", text: jsonOf(report) }, { label: "Replays", name: "counterfactuals.md", text: counterfactualTable(report) }]);
    return { report, ...files };
  });
  return { ...made, directory };
}

/** Nothing but Node, and so only for incidents that need nothing else. */
function openMockLab(incident: Incident): Open<Lab> {
  const adapter = adapterOf(incident);
  const { needs } = adapter;
  if (needs.length > 0) throw new UsageError(`${incident.id} runs on ${needs.join(" and ")}, and mock has only Node. Give --provider container, or --provider virtax with a proof`);
  return async () => ({ provider: new MockLab(adapter) });
}

/** Refuses what is missing before anything is made. The image is never fetched from here. */
async function openContainerLab(incident: Incident, image = LOCAL_GUEST_IMAGE): Promise<Open<Lab>> {
  const digest = await localImage(image);
  return async ({ runId }) => {
    warn(`Everything this run makes is a container labelled rewindlens-run=${runId}`);
    // By its digest, so that what runs is what was looked up, also when the tag is moved meanwhile.
    return { provider: new ContainerLab({ image: digest, runId, adapter: adapterOf(incident) }), image: () => ({ reference: image, digest }) };
  };
}

/** What a diagnosis has besides the branches at work: the source, and one that is left alone. */
const BESIDE = 2;

async function openLab(values: Values, incident: Incident, trace: Trace, concurrency: number): Promise<Open<Lab>> {
  if (values.provider !== "container") return await opener(values, incident, async () => contentsOf(incident, trace), async (opening) => openMockLab(incident)(opening), (live, made): Lab => new live.VirtaxLab(made), concurrency + BESIDE);
  onlyForCluster(values, ["proof", "trust", "wait", "own-image", "own-data", "cpus", "memory"]);
  return await openContainerLab(incident, values.image);
}

async function reproduceCommand(args: string[]): Promise<number> {
  // Six machines, at most three at once: there is no budget to give, and nothing to do side by side.
  const { values } = parseOptions("reproduce", args);
  const { incident, trace } = recordedTrace(values, incidentIds[0]!);
  const settings: DiagnosisSettings = {
    concurrency: 1,
    maxRuns: REPRODUCTION_REPLAYS,
    maxMs: wholeNumber("--time", values.time, 100, 86_400_000),
    execTimeoutMs: wholeNumber("--timeout", values.timeout ?? "60000", 100, 600_000),
    exact: false,
    shown: shownBy(values),
  };
  const { report, directory, saved, whole } = await executeDiagnosis(incident, trace, settings, await openLab(values, incident, trace, settings.concurrency));
  print(values.json, [formatReproduction(report), ...storageOf(report), ...linesOf(saved, directory)]);
  if (reportLeftovers(report.evidence.cleanup)) return EXIT.leftovers;
  if (!whole) return EXIT.inconclusive;
  if (isReproduced(report)) return EXIT.ok;
  return report.body.outcome === "not-reproduced" ? EXIT.nothingAccepted : EXIT.inconclusive;
}

async function diagnoseCommand(args: string[]): Promise<number> {
  const { values } = parseOptions("diagnose", args);
  const { incident, trace } = recordedTrace(values, incidentIds[0]!);
  if (values.exact && trace.events.length > MOST_EVENTS_EXACT) throw new UsageError(`--exact takes a trace of at most ${MOST_EVENTS_EXACT} events, and this one has ${trace.events.length}`);
  const settings: DiagnosisSettings = {
    concurrency: wholeNumber("--parallel", values.parallel ?? "2", 1, MOST_CONCURRENT),
    maxRuns: wholeNumber("--budget", values.budget ?? String(values.exact ? BUDGET.exact : BUDGET.usual), 1, 100_000),
    confirmRuns: wholeNumber("--confirmations", values.confirmations ?? String(CONFIRMATIONS.least), CONFIRMATIONS.least, CONFIRMATIONS.most),
    maxMs: wholeNumber("--time", values.time, 100, 86_400_000),
    execTimeoutMs: wholeNumber("--timeout", values.timeout ?? "60000", 100, 600_000),
    exact: values.exact,
    shown: shownBy(values),
  };
  const open = await openLab(values, incident, trace, settings.concurrency);
  const { report, directory, saved, whole } = await executeDiagnosis(incident, trace, settings, open);
  print(values.json, [formatDiagnosis(report), ...storageOf(report), ...linesOf(saved, directory)]);
  if (reportLeftovers(report.evidence.cleanup)) return EXIT.leftovers;
  if (!whole) return EXIT.inconclusive;
  return { diagnosed: EXIT.ok, "not-reproduced": EXIT.nothingAccepted, inconclusive: EXIT.inconclusive }[report.body.outcome];
}

const mockLabs: LabSource = { info: new MockLab().info, forks: "rebuilt", open: () => new MockLab() };
/** MOCK has no disks. It shows the order of things, and that nothing is compared. */
const mockPrepared: PreparedSource = { ...mockLabs, prepare: async () => null, inspect: async () => null, remove: async () => ({ removed: [], left: [] }) };

async function benchmarkCommand(args: string[]): Promise<number> {
  const { values } = parseOptions("benchmark", args);
  const { incident, trace } = recordedTrace(values, MEASURED);
  const limits = {
    pairs: wholeNumber("--pairs", values.pairs ?? String(MEDIAN_FROM), 1, 200),
    parallel: wholeNumber("--parallel", values.parallel ?? "1", 1, MOST_CONCURRENT),
    maxMs: wholeNumber("--time", values.time, 100, 86_400_000),
    execTimeoutMs: wholeNumber("--timeout", values.timeout ?? "60000", 100, 600_000),
    workloads: workloadsOf(values.workload, incident),
  } satisfies Partial<BenchmarkOptions>;
  if (values.provider === "mock") openMockLab(incident);
  if (values.pin && (values.boot !== "pristine" || values.provider !== "virtax")) throw new UsageError("--pin goes with --boot pristine and --provider virtax. There is no disk to pin otherwise");
  if (values["compare-disk"] && (values.boot !== "pristine" || values.provider !== "virtax")) throw new UsageError("--compare-disk goes with --boot pristine and --provider virtax. There is no disk to read otherwise");
  if (values.boot === "pristine") return await preparedCommand(values, incident, trace, limits);
  if (values.boot !== undefined && values.boot !== "image") throw new UsageError(`--boot takes image or pristine, not ${values.boot}`);
  const open = await opener(values, incident, async () => contentsOf(incident, trace), async () => ({ provider: mockLabs }), (live, made): LabSource => {
    const { info, forks } = new live.VirtaxLab(made);
    const open: LabSource["open"] = (timed) =>
      new live.VirtaxLab({ ...made, observe: { ...made.observe, timed: (timing) => (timed?.(timing), made.observe?.timed?.(timing)) } });
    return { info, forks, open };
  }, limits.parallel + BESIDE);
  const started = new Date();
  const { report: { sealed: report, saved, whole }, directory } = await recorded("benchmarks", open, shownBy(values), withOvertime(limits.maxMs), async ({ provider: source, ...opened }, { runId, emit, signal, deadline }, into) => {
    const { body, evidence } = await benchmark({ source, incident, trace, emit, signal, deadline, ...limits });
    const sealed = sealBenchmark(infoOf(runId, started, limits.parallel, opened), clean(body), clean(evidence));
    return { sealed, ...(await save(into, [{ label: "Report", name: "benchmark.json", text: jsonOf(sealed) }])) };
  });
  print(values.json, [formatBenchmark(report), ...storageOf(report), ...linesOf(saved, directory)]);
  if (reportLeftovers(report.evidence.cleanup)) return EXIT.leftovers;
  return whole && report.body.outcome === "measured" ? EXIT.ok : EXIT.inconclusive;
}

async function preparedCommand(values: Values, incident: Incident, trace: Trace, limits: Pick<BenchmarkOptions, "pairs" | "parallel" | "maxMs" | "execTimeoutMs" | "workloads">): Promise<number> {
  const open = await opener<PreparedSource>(values, incident, async () => contentsOf(incident, trace), async () => ({ provider: mockPrepared }), (live, made, { emit }) => {
    const label = `forklab-run=${live.pristineRunId(made.runId)}`;
    warn(`The prepared disk has a label of its own: ${label}`);
    if (values.pin) warn("PINNED     every worker of the cluster is asked to keep the whole prepared disk on its own disk, until the disk is removed. That takes room there, and no measured figure says that it pays");
    if (values["compare-disk"]) warn("READ WHOLE two machines more read every file of a copy of the prepared disk, one before the first sample and one after the last. The first may bring all of it to a worker's own disk");
    return new live.PristineDisk({ lab: made, pin: values.pin, compareContents: values["compare-disk"], created: (resource) => emit("resource.created", { ...resource, label }) });
  }, limits.parallel + BESIDE);
  const started = new Date();
  const { report: { sealed: report, saved, whole }, directory } = await recorded("benchmarks", open, shownBy(values), withOvertime(limits.maxMs), async ({ provider: source, ...opened }, { runId, emit, signal, deadline }, into) => {
    const { body, evidence } = await preparedBenchmark({ source, incident, trace, emit, signal, deadline, ...limits });
    const sealed: PreparedBenchmarkReport = sealBenchmark(infoOf(runId, started, limits.parallel, opened), clean(body), clean(evidence));
    return { sealed, ...(await save(into, [{ label: "Report", name: "benchmark.json", text: jsonOf(sealed) }])) };
  });
  print(values.json, [formatPrepared(report), ...storageOf(report), ...linesOf(saved, directory)]);
  const { cleanup, removal } = report.evidence;
  if (reportLeftovers({ removed: [], left: [...cleanup.left, ...removal.left] })) return EXIT.leftovers;
  return whole && report.body.outcome === "measured" ? EXIT.ok : EXIT.inconclusive;
}

/** The trace that is asked for, and the application it is of. */
function recordedTrace(values: Values, incidentByDefault: string): { incident: Incident; trace: Trace } {
  const recorded = readTrace(values.trace ?? tracePath(incidentOf(values.incident ?? incidentByDefault).id));
  if (values.incident !== undefined && recorded.incident !== values.incident) throw new UsageError(`${values.trace} is a trace of ${recorded.incident}, not of ${values.incident}`);
  const adapter = adapterOf(incidentOf(recorded.incident));
  for (const event of recorded.events) {
    const problem = adapter.problemWith?.(event) ?? null;
    if (problem !== null) throw new UsageError(`this trace cannot be used: ${event.id}: ${problem}`);
  }
  const trace = values.seed === undefined ? recorded : { ...recorded, seed: wholeNumber("--seed", values.seed, 0, 2 ** 32 - 1) };
  const incident = incidentOf(recorded.incident);
  return { incident: withTrace(incident, trace, readTrace(tracePath(incident.id))), trace };
}

function workloadsOf(given: string | undefined, { id, workload }: Incident): (number | null)[] {
  if (workload === undefined) {
    if (given !== undefined) throw new UsageError(`the warm-up of ${id} has no length to choose. That of ${MEASURED} has`);
    return [null];
  }
  if (given === undefined) return [workload.size];
  const sizes = [...new Set(given.split(",").map((size) => wholeNumber("--workload", size.trim(), 0, workload.most)))];
  if (sizes.length > 6) throw new UsageError("--workload takes at most 6 lengths");
  return sizes;
}

/** What the earlier experiment puts into machines, whose shop is this repository's own. Candidates from elsewhere are somebody's. */
async function contentsOfRun(directory: string): Promise<Contents> {
  const [subject, candidates] = await Promise.all([checkoutSubject(), loadCandidates(directory)]);
  const files = (whose: string, all: ReadonlyMap<string, Uint8Array>): Part[] => [...all].map(([path, bytes]) => ({ what: `${whose}: ${path}`, path, text: new TextDecoder().decode(bytes) }));
  return {
    own: resolve(directory) === resolve(OWN_CANDIDATES) ? null : `the candidates in ${directory}`,
    parts: [...files("the shop", subject.files), ...candidates.flatMap(({ id, files: all }) => [{ what: "the name of a candidate", text: id, machine: `candidate-${id}` }, ...files(`the candidate ${id}`, all)])],
  };
}

/** On this computer there is no machine to wait for, and nothing that a proof could vouch for. */
function onlyForCluster(values: Values, options: readonly ("proof" | "trust" | "wait" | "image" | "own-image" | "own-data" | "cpus" | "memory")[]): void {
  const odd = options.find((option) => values[option] !== undefined && values[option] !== false);
  if (odd !== undefined) throw new UsageError(`--${odd} goes with --provider virtax`);
}

const sizeFrom = ({ cpus, memory }: Values): Size => ({
  cpus: wholeNumber("--cpus", cpus ?? String(USUAL_SIZE.cpus), SIZES.cpus.least, SIZES.cpus.most),
  memoryBytes: wholeNumber("--memory", memory ?? String(USUAL_SIZE.memoryBytes / 2 ** 20), SIZES.memoryMiB.least, SIZES.memoryMiB.most) * 2 ** 20,
});

/** Opens MOCK, or a cluster that a smoke test vouches for. There is no third way. */
async function opener<Made>(
  values: Values,
  incident: Incident | null,
  /** What would go into the machines of a cluster. Asked for only where there is one. */
  contents: () => Promise<Contents>,
  mock: Open<Made>,
  make: Parameters<typeof openVirtax<Made>>[1],
  /** The most machines there are at once. */
  machines: number,
): Promise<Open<Made>> {
  const waitMs = wholeNumber("--wait", values.wait ?? WAIT_MS, 1000, 3_600_000);
  if (values.provider === "virtax") {
    const adapter = incident === null ? undefined : adapterOf(incident);
    if (adapter !== undefined && adapter.needs.length > 0 && values.image === undefined) {
      throw new UsageError(`${incident!.id} needs ${adapter.needs.join(" and ")} in its machines besides Node. Give --image with an image made from guest/postgres that the cluster can fetch. See guides/postgres-guest.md`);
    }
    const asked = { proof: values.proof, trust: values.trust, image: values.image ?? DEFAULT_IMAGE, waitMs, contents: await contents(), ownData: values["own-data"], ownImage: values["own-image"], size: sizeFrom(values), machines };
    return await openVirtax(asked, (live, made, rest) => make(live, { ...made, ...(adapter === undefined ? {} : { adapter }) }, rest));
  }
  if (values.provider === "container") throw new UsageError("container goes with diagnose and reproduce. It rebuilds every fork, so there is nothing to compare or to time");
  if (values.provider !== "mock") throw new UsageError(`no such provider: ${values.provider}`);
  onlyForCluster(values, ["proof", "trust", "wait", "image", "own-image", "own-data", "cpus", "memory"]);
  return mock;
}

async function smoke(args: string[]): Promise<number> {
  const { values } = parseOptions("smoke", args);
  if (!values.live) throw new UsageError("this makes five microVMs on the cluster at VIRTAX_API, and removes them. Add --live to do so");
  const waitMs = wholeNumber("--wait", values.wait ?? WAIT_MS, 1000, 3_600_000);
  const execTimeoutMs = wholeNumber("--timeout", values.timeout ?? "60000", 100, 600_000);
  const size = sizeFrom(values);
  const settings = clusterSettings();
  const live = await loadLive();
  const image = values.image ?? DEFAULT_IMAGE;
  const inventory = preflight(live.SMOKE_CONTENTS, image, { ownImage: values["own-image"], key: settings.apiKey });
  const runId = newRunId();
  return await interruptible(async (signal) => {
    const connection = await live.openCluster(settings);
    const directory = join(DATA, "live", runId);
    let journal: Journal | undefined;
    const closing: (() => void)[] = [];
    const close = async () => {
      for (const each of closing) each();
      if (journal !== undefined) endJournal(journal, runId);
      await connection.client.close();
    };
    return await inDirectory(directory, close, async (log) => {
      const calls = new live.Calls({ callMs: live.CALL_MS, retryMs: live.CALL_MS, signal });
      const room = await live.roomFor(connection.client, calls, size, 5);
      if (room.impossible !== null) throw new UsageError(`${room.impossible}. Nothing was made`);
      journal = await openJournal(live, runId, connection);
      announce(connection.build, runId);
      if (room.tight !== null) warn(oneLine(`TIGHT      ${room.tight}. The cluster keeps no room free for a run, so machines may have to wait or be refused`));
      warn(formatInventory(inventory));
      warn(oneLine(live.formatHostBoundary(await live.hostServicesOn(connection.client, calls))));
      const info = { kind: "virtax", label: "Virtax cluster", live: connection.live, capturesMemory: false } as const;
      const { sinks, close: closeRaw } = sinksOf(log.sink, directory, shownBy(values));
      closing.push(closeRaw);
      const emit = eventStream({ runId, provider: info }, sinks);
      emit("capture.inventory", inventory);
      emit("capacity.checked", room);
      const evidence = live.sealSmoke(clean(await live.runSmoke({ connection, runId, image, secrets: [settings.apiKey], expires: inventory.expires, emit, waitMs, execTimeoutMs, signal, journal, size })));
      const tape = onTape(emit);
      tape.emit("smoke.finished", { outcome: evidence.body.outcome, digest: evidence.digest });
      const lost = tape.problem();
      if (lost !== null) warn(oneLine(`NOT SAVED  smoke.json: ${lost}`));
      // Without a whole record it vouches for nothing, and so it is not left lying around as a proof.
      const { saved, whole } = lost === null ? await save(directory, [{ label: "Evidence", name: "smoke.json", text: jsonOf(evidence) }]) : { saved: [], whole: false };
      print(values.json, [live.formatSmoke(evidence), ...linesOf(saved, directory)]);
      if (reportLeftovers(evidence.body.cleanup)) return EXIT.leftovers;
      if (!whole) return EXIT.inconclusive;
      if (evidence.body.outcome === "passed") return EXIT.ok;
      return Object.values(evidence.body.proofs).includes("failed") ? EXIT.checkFailed : EXIT.inconclusive;
    });
  });
}

/** What killed runs may have left behind. It is a list to read, and there is no option that removes anything. */
async function leftovers(args: string[]): Promise<number> {
  const { given } = parseOptions("leftovers", args);
  const provider = given.provider ?? "container";
  const list = async (): Promise<[found: Labelled[], where: string, label: string]> => {
    if (provider === "container") return [await containersOf(), "this computer", CONTAINER_LABEL];
    if (provider !== "virtax") throw new UsageError(`leftovers takes --provider container or virtax, not ${provider}`);
    const settings = clusterSettings();
    const live = await loadLive();
    const { client } = await live.openCluster(settings);
    try {
      return [await labelledOn(client, live.RUN_LABEL), "the cluster", live.RUN_LABEL];
    } finally {
      await client.close();
    }
  };
  const [found, where, label] = await list();
  say(formatLabelled(found, where, label));
  return found.length === 0 ? EXIT.ok : EXIT.leftovers;
}

/** Runs that were killed, or that could not see everything removed. The cluster is asked only about one that is named. */
async function recover(args: string[]): Promise<number> {
  const { values, positionals } = parseOptions("recover", args);
  const [run, ...extra] = positionals;
  if (extra.length > 0) throw new UsageError("recover takes one run");
  if (values["hand-over"] !== undefined || values["take-over"] !== undefined || values.key !== undefined || values.trust !== undefined) return await handover(run, values);
  const live = await loadLive();
  const { bringUp, fromCopy, heldAgainst, withoutItsCopy } = await import("./providers/virtax/copies.ts");
  const copies = await copiesHere();
  if (values["from-copy"] === true) {
    if (run === undefined || values.confirm !== undefined || values["not-made"] !== undefined || values.adopt !== undefined) throw new UsageError("--from-copy goes with a run, and with nothing else");
    if (copies === null) throw new UsageError("--from-copy needs REWIND_JOURNAL_COPY, which says where the copies are");
    const { added, aside } = fromCopy(runNamed(run), await privateDirectory(JOURNALS), copies);
    say([
      `Taken from its copy  ${added} lines of the journal of ${run}. Nothing was asked of a cluster`,
      ...(aside === null ? [] : [`What was there is kept as ${fromHere(JOURNALS, basename(aside))}`]),
      `To see what is there of it: node src/cli.ts recover ${run}`,
    ].join("\n"));
    return EXIT.ok;
  }
  const held = heldAgainst(JOURNALS, copies);
  const found = live.unfinishedIn(JOURNALS, held);
  if (run === undefined) {
    if (values.confirm !== undefined || values["not-made"] !== undefined || values.adopt !== undefined) throw new UsageError("--confirm goes with the run that the plan is of, and --not-made goes with both. --adopt goes with a run too");
    say(live.formatUnfinished(found, process.env["VIRTAX_API"]?.trim() ? apiSha256Of(process.env["VIRTAX_API"]) : null));
    return found.unfinished.length + found.unreadable.length === 0 ? EXIT.ok : EXIT.leftovers;
  }
  if (values["not-made"] !== undefined && values.confirm === undefined) throw new UsageError("--not-made goes with --confirm and the digest of the plan that it is about");
  const adopt = values.adopt?.split(",").map((id) => id.trim());
  if (adopt?.some((id) => !/^\w{1,64}$/.test(id))) throw new UsageError("--adopt takes the ids of things as a plan names them, with commas between them");
  // One that is closed as well: something of it can have come since.
  const journal = held.all.find(({ header }) => header.run === run);
  const bad = held.unreadable.find(({ name }) => name === `${run}.jsonl`);
  if (journal === undefined && bad !== undefined) throw new UsageError(`the journal of ${run} is not gone by: ${bad.why}`);
  if (journal === undefined) throw new UsageError(`there is no unfinished run ${run} here. The list of them: node src/cli.ts recover`);
  const settings = clusterSettings();
  live.assertRecoverable(journal, settings.apiSha256);
  const alone = withoutItsCopy(journal, copies);
  if (alone !== null) warn(oneLine(`NOT COMPARED  the journal of ${run}: ${alone}`));
  const { client } = await live.openCluster(settings);
  try {
    if (values.confirm === undefined) {
      const plan = await live.planFor(journal, client, { adopt });
      if (journal.entries.closed && plan.remove.length + plan.stays.length === 0) throw new UsageError(`there is no unfinished run ${run} here. Its journal is closed, and nothing with the label of it is on the cluster`);
      say(live.formatPlan(plan));
      return plan.remove.length + plan.unseen.length + plan.stays.length === 0 ? EXIT.ok : EXIT.leftovers;
    }
    const { removed, left, wanted, vouched, stays, closed, uncopied } = await live.carryOut({ path: journal.path, digest: values.confirm, apiSha256: settings.apiSha256, client, notMade: values["not-made"], adopt, ...(copies === null ? {} : { bringUp: (path: string) => bringUp(path, copies) }) });
    if (uncopied !== null) warn(oneLine(`NOT COPIED  what was done now stands in the journal of ${run} and not in its copy: ${uncopied}`));
    say([
      `Removed    ${removed.length} of ${wanted}. A thing counts as removed when the cluster, asked for it by its id, has none such`,
      ...(vouched === 0 ? [] : [`On your word  ${vouched} asked for without an answer. Nothing here has seen that it was never made. The journal has what you gave for it`]),
      ...stays.map(({ kind, id, why }) => oneLine(`STAYS      ${kind} ${id}: ${why}`)),
      closed ? "Finished   nothing that the journal of this run knows is left" : `NOT FINISHED  ask again: node src/cli.ts recover ${run}`,
    ].join("\n"));
    return reportLeftovers({ removed, left }) || !closed || stays.length > 0 ? EXIT.leftovers : EXIT.ok;
  } finally {
    await client.close();
  }
}

/** One computer gives up a run and another takes it, by a file that whoever runs both carries over. No cluster is asked for anything. */
async function handover(run: string | undefined, values: Values): Promise<number> {
  const { "hand-over": to, "take-over": from, key, trust } = values;
  if (values.confirm !== undefined || values["not-made"] !== undefined || values.adopt !== undefined) throw new UsageError("--confirm, --adopt and --not-made go with a plan, and not with a run that changes computers");
  const { handOver, handoverOf, takeOver } = await import("./providers/virtax/handover.ts");
  const { readJournal } = await loadLive();
  const { apiSha256 } = clusterSettings();
  if (to !== undefined) {
    if (from !== undefined || trust !== undefined || key === undefined || run === undefined) throw new UsageError("to hand a run over: recover <run> --hand-over <computer> --key <private key>");
    const signing = readPrivateKey(key);
    const path = join(JOURNALS, `${runNamed(run)}.jsonl`);
    if (!existsSync(path)) throw new UsageError(`there is no run ${run} here`);
    // Given already, and the file did not get there. It can be made again for that computer, and for no other.
    const again = readJournal(path).entries.handed;
    if (again !== null && again !== to) throw new UsageError(`run ${run} was handed over to ${again}. Nothing was changed`);
    const copies = await copiesHere();
    const { bringUp, COPY_VARIABLE } = await import("./providers/virtax/copies.ts");
    if (readJournal(path).header.copied === true && copies === null) throw new UsageError(`the journal of ${run} has a second copy, which has to say as well that the run is not this computer's any more. ${COPY_VARIABLE} does not say where it is. Nothing was handed over`);
    const given = again === null ? handOver(path, { to, key: signing, apiSha256 }) : handoverOf(path, { key: signing });
    // Before anybody can carry it away. Otherwise the copy would still give the run to this computer.
    const uncopied = copies === null ? null : bringUp(path, copies);
    if (uncopied !== null) throw new UsageError(`the copy of the journal of ${run} does not say yet that it is handed over (${uncopied}), so nothing was signed for ${to}. This computer will not recover it any more. Ask for the same again`);
    const directory = await privateDirectory(join(DATA, "handovers"));
    await writePrivate(join(directory, `${run}.json`), `${JSON.stringify(given)}\n`);
    say(`Handed over  ${run} to ${to}. This computer will not recover it any more\nTo carry there, privately, within an hour: ${fromHere(directory, `${run}.json`)}\nSigned with  ${given.keyId}`);
    return EXIT.ok;
  }
  if (from === undefined || trust === undefined || key !== undefined || run !== undefined) throw new UsageError("to take a run over: recover --take-over <file> --trust <public key of who hands it over>");
  const path = takeOver(readJsonFile(from, MOST_BYTES.report), await privateDirectory(JOURNALS), { trusted: readTrustedKey(trust), apiSha256 });
  say(`Taken over   ${readJournal(path).header.run}. Nothing was asked of a cluster. To see what is there of it: node src/cli.ts recover ${readJournal(path).header.run}`);
  return EXIT.ok;
}

/** It becomes the name of a file. */
function runNamed(run: string): string {
  if (!/^[A-Za-z0-9][\w-]{0,199}$/.test(run)) throw new UsageError(`there is no run ${run} here`);
  return run;
}

/** Looks, says what it found, and has no option that removes anything. */
async function reconcileCommand(args: string[]): Promise<number> {
  const { values } = parseOptions("reconcile", args);
  if (values.times !== undefined && values.every === undefined) throw new UsageError("--times goes with --every");
  const every = values.every === undefined ? null : wholeNumber("--every", values.every, 10, 86_400);
  const times = every === null ? 1 : wholeNumber("--times", values.times ?? "1000000", 1, 1_000_000);
  const settings = clusterSettings();
  const live = await loadLive();
  const { formatLook, needsSomebody, reconcile, Sightings } = await import("./providers/virtax/reconcile.ts");
  return await interruptible(async (signal) => {
    const sightings = new Sightings(join(await privateDirectory(DATA), "reconcile.db"));
    let code: number = EXIT.ok;
    try {
      for (let look = 1; look <= times && !signal.aborted; look++) {
        try {
          const { client } = await live.openCluster(settings);
          try {
            const calls = new live.Calls({ callMs: 30_000, retryMs: 10_000, signal });
            const found = await reconcile({ client, calls, journals: JOURNALS, copies: await copiesHere(), apiSha256: settings.apiSha256, sightings, holder: `${hostname()} ${process.pid}` });
            say(formatLook(found));
            code = needsSomebody(found) ? EXIT.leftovers : EXIT.ok;
          } finally {
            await client.close();
          }
        } catch (error) {
          // One look that fails says nothing of the cluster. The next may succeed, and the last one decides.
          if (every === null) throw error;
          warn(oneLine(`NOT KNOWN  ${new Date().toISOString()}: ${error instanceof Error ? error.message : String(error)}`));
          code = EXIT.inconclusive;
        }
        if (every !== null && look < times) await sleep(every * 1000, undefined, { signal }).catch(() => {});
      }
      return code;
    } finally {
      sightings.close();
    }
  });
}

/** Goes through the runs that ended without seeing everything removed. It has no way to remove anything unless `--remove` is given. */
async function reapCommand(args: string[]): Promise<number> {
  const { values } = parseOptions("reap", args);
  if (values.times !== undefined && values.every === undefined) throw new UsageError("--times goes with --every");
  const every = values.every === undefined ? null : wholeNumber("--every", values.every, 10, 86_400);
  const times = every === null ? 1 : wholeNumber("--times", values.times ?? "1000000", 1, 1_000_000);
  const most = wholeNumber("--most", values.most ?? "5", 1, 100);
  const remove = values.remove === true;
  const settings = clusterSettings();
  const live = await loadLive();
  const { AlreadyReaping, formatReaped, isClean, reap, Turns } = await import("./providers/virtax/reaper.ts");
  return await interruptible(async (signal) => {
    const turns = new Turns(join(await privateDirectory(DATA), "reaper.db"));
    const open = async () => {
      const { client } = await live.openCluster(settings);
      return { client, close: async () => await client.close() };
    };
    let code: number = EXIT.ok;
    try {
      for (let look = 1; look <= times && !signal.aborted; look++) {
        try {
          const reaped = await reap({ open, journals: JOURNALS, copies: await copiesHere(), apiSha256: settings.apiSha256, turns, holder: `${hostname()} ${process.pid}`, remove, most, signal });
          say(formatReaped(reaped));
          code = reaped.unknown !== null ? EXIT.inconclusive : isClean(reaped) ? EXIT.ok : EXIT.leftovers;
        } catch (error) {
          if (every === null && !(error instanceof AlreadyReaping)) throw error;
          warn(oneLine(`NOT KNOWN  ${new Date().toISOString()}: ${error instanceof Error ? error.message : String(error)}`));
          code = EXIT.inconclusive;
        }
        if (every !== null && look < times) await sleep(every * 1000, undefined, { signal }).catch(() => {});
      }
      return code;
    } finally {
      turns.close();
    }
  });
}

/** What is in an image that is a file here. It says so, and decides nothing: a cluster is given the images that are known, and no other. */
async function scanImageCommand(args: string[]): Promise<number> {
  const { positionals } = parseOptions("scan-image", args);
  const [path, ...extra] = positionals;
  if (path === undefined || extra.length > 0) throw new UsageError("scan-image takes one archive, as `docker save <image> --output <file>` writes it");
  const key = process.env["VIRTAX_API_KEY"];
  const { formatScan, scanImage } = await import("./live/image-scan.ts");
  const scan = await scanImage(resolve(path), key === undefined || key === "" ? [] : [key]);
  say(formatScan(scan));
  return scan.unseen.length > 0 ? EXIT.inconclusive : scan.findings.length > 0 ? EXIT.checkFailed : EXIT.ok;
}

/** For whoever signs what another computer, or another person, has to be able to believe. */
async function keygen(args: string[]): Promise<number> {
  const { positionals } = parseOptions("keygen", args);
  const [path, ...extra] = positionals;
  if (path === undefined || extra.length > 0) throw new UsageError("keygen takes the name of one new file");
  const { keyId, publicPath } = newKeys(resolve(path));
  say(`Private    ${path}, for you alone. Whoever has it can sign as you\nPublic     ${publicPath}, for whoever is to believe you\nKey        ${keyId}, to compare over another way than the one the file takes`);
  return EXIT.ok;
}

/** Signs evidence that would vouch for a run today, for the runs of an operator. What it signs has to be read first by whoever has the key. */
async function attest(args: string[]): Promise<number> {
  const { given, positionals } = parseOptions("attest", args);
  const [path, ...extra] = positionals;
  if (path === undefined || extra.length > 0 || given.key === undefined || given.out === undefined) throw new UsageError("to sign a proof: attest <smoke.json> --key <private key> --out <new file>");
  const live = await loadLive();
  const made = live.attest(readReport(path), { key: readPrivateKey(resolve(given.key)), once: given.once === true });
  try {
    writeNew(resolve(given.out), jsonOf(made));
  } catch (error) {
    throw new UsageError(`${given.out} was not written: ${(error as NodeJS.ErrnoException).code === "EEXIST" ? "it is there already" : (error as Error).message}`);
  }
  const { statement, keyId } = made.attestation;
  say(`Signed     smoke test ${statement.runId}, on build ${statement.build}, until ${statement.expiresAt}, for ${statement.once ? "one run" : "any run before that"}\nKey        ${keyId}\nWritten    ${given.out}`);
  return EXIT.ok;
}

/** Loaded only here, since the store it uses is one that Node still calls experimental, and says so. */
async function service(args: string[]): Promise<number> {
  const { given, positionals } = parseOptions("service", args);
  const { serviceCommand } = await import("./service/command.ts");
  return await interruptible((signal) => serviceCommand(positionals, given, DATA, say, signal));
}

/** What earlier runs have stored here. It is a list to read as well. */
async function stored(args: string[]): Promise<number> {
  parseOptions("stored", args);
  say(formatStored(await storedIn(DATA), DATA));
  return EXIT.ok;
}

async function verify(args: string[]): Promise<number> {
  const { values, given, positionals } = parseOptions("verify", args);
  const [named, ...extra] = positionals;
  if (named === undefined || extra.length > 0) throw new UsageError("verify takes one report");
  const path = await reportIn(named);
  const old = readReport(path) as Report | DiagnosisReport | BenchmarkReport | null;
  if (old === null) throw new UsageError(`${path} is not a RewindLens report`);
  if (isBenchmark(old) || isPrepared(old)) onlyThese(given, [], "a benchmark, which is not run again");
  if (isBenchmark(old)) return verifyBenchmark(old, () => followsFromSamples(old));
  if (isPrepared(old)) return verifyBenchmark(old, () => followsFromPrepared(old));
  if (isDiagnosis(old)) onlyThese(given, ["parallel"], "a diagnosis, which is run again with its own settings");
  if (isDiagnosis(old)) return await verifyDiagnosis(old, values.parallel ?? "2");
  if (old.body?.schema !== "forklab.report/1") throw new UsageError(`${path} is not a RewindLens report`);

  if (digestOfBody(old.body) !== old.digest) {
    warn("CHANGED    the report's body no longer matches its digest");
    return EXIT.mismatch;
  }
  say("Intact     the body matches its digest");
  if (old.body.provider.kind !== "mock") {
    warn(`NOT RERUN  only mock runs can be run again here, and this one is ${oneLine(String(old.body.provider.label))}`);
    return EXIT.inconclusive;
  }
  const { report, directory, whole } = await execute({ ...runOptions(values), shown: { json: false, raw: false } }, openMock);
  if (!whole) return EXIT.inconclusive;
  say(`Report     ${fromHere(directory, "report.json")}`);
  return compare(old, report);
}

/** One file to open in a browser, with the reports in it. It needs no server and no network. */
async function view(args: string[]): Promise<number> {
  const { positionals } = parseOptions("view", args);
  if (positionals.length < 1 || positionals.length > 2) throw new UsageError("view takes a diagnosis, a benchmark, or one of each");
  const reports = await Promise.all(positionals.map(async (given) => {
    const path = await reportIn(given);
    // Read once, so that the page holds the very text that was checked.
    const source = textOf(readNamed(path, MOST_BYTES.report), path);
    const report = parseJson(source, path) as DiagnosisReport | BenchmarkReport;
    const schema = report?.body?.schema;
    if (report !== null && isPrepared(report)) throw new UsageError(`${path} is a benchmark on a prepared disk, and the page does not show those yet. Its figures are printed when it is made, and verify checks them`);
    if (schema !== "rewind.diagnosis/1" && schema !== "rewind.benchmark/1") throw new UsageError(`${path} is neither a diagnosis nor a benchmark`);
    // The page says so too. It shows the file as it is.
    if (!(schema === "rewind.benchmark/1" ? isIntactBenchmark(report as BenchmarkReport) : isIntact(report as DiagnosisReport))) warn(`CHANGED    ${path} does not match its digests`);
    return { schema, name: basename(path), source };
  }));
  if (reports.length === 2 && reports[0]!.schema === reports[1]!.schema) throw new UsageError("view takes one diagnosis and one benchmark, not two of a kind");
  const directory = await privateDirectory(join(DATA, "views"));
  const name = `${newRunId()}.html`;
  await writePrivate(join(directory, name), withReports(readViewer(), reports.map(({ name, source }) => ({ name, source }))));
  say(`Page         ${fromHere(directory, name)}\nOpen it in a browser. It holds the reports and loads nothing.`);
  return EXIT.ok;
}

/** What may be shown of a diagnosis, or nothing at all when anything in it has no place in public. */
async function publish(args: string[]): Promise<number> {
  const { values, positionals } = parseOptions("publish", args);
  const [given, ...extra] = positionals;
  if (given === undefined || extra.length > 0) throw new UsageError("publish takes one diagnosis");
  const path = await reportIn(given);
  const report = readReport(path) as DiagnosisReport | null;
  if (report?.body?.schema !== "rewind.diagnosis/1") throw new UsageError(`${path} is no diagnosis`);
  const { text, digest, unreviewed, released } = release(clean(report), values.reviewed);
  const directory = await privateDirectory(join(DATA, released ? "published" : "drafts"));
  await writePrivate(join(directory, `${report.run.id}.json`), text);
  if (!released) {
    throw new UsageError(
      `nothing was published. This report has words that are not known to be synthetic:\n${unreviewed.map((why) => `  - ${why}`).join("\n")}\n` +
        `Read all of the draft, ${fromHere(directory, `${report.run.id}.json`)}. If all of it may be public, say so for this very text:\n` +
        `  node src/cli.ts publish ${given} --reviewed ${digest}`,
    );
  }
  say(`Public copy  ${fromHere(directory, `${report.run.id}.json`)}\nIt has no digest of its own to check it by. Whoever has the report can compare the digest it names.`);
  return EXIT.ok;
}

/** The report itself, or the one in a run's directory. */
async function reportIn(given: string): Promise<string> {
  const found = await stat(given).catch(() => {
    throw new UsageError(`there is no ${given}`);
  });
  if (!found.isDirectory()) return given;
  return join(given, ["diagnosis.json", "benchmark.json"].find((name) => existsSync(join(given, name))) ?? "report.json");
}

const isBenchmark = (report: Report | DiagnosisReport | BenchmarkReport): report is BenchmarkReport => report.body?.schema === "rewind.benchmark/1";

const isPrepared = (report: object): report is PreparedBenchmarkReport => (report as PreparedBenchmarkReport).body?.schema === "rewind.prepared-benchmark/1";

/** Measured times never come out the same twice, so there is nothing to run again. The figures can be worked out again. */
function verifyBenchmark(old: BenchmarkReport | PreparedBenchmarkReport, follows: () => boolean): number {
  if (!isIntactBenchmark(old)) {
    warn("CHANGED    the benchmark no longer matches its digests");
    return EXIT.mismatch;
  }
  say("Intact     conclusions and measurements match their digests");
  const { body, evidence } = old;
  const { odd, lacking } = brokenPairs(evidence.samples, body);
  // An early end leaves pairs out, and says so. A benchmark that says it measured all of them has to have them.
  const broken = odd ?? (body.outcome === "measured" ? lacking : null);
  if (broken !== null) {
    warn(`INCOMPLETE its samples are not the ${body.settings.pairs * body.plans.length} pairs it was asked for: ${broken}`);
    return EXIT.mismatch;
  }
  if (!follows()) {
    warn("DIFFERENT  its figures do not follow from the samples in it");
    return EXIT.mismatch;
  }
  say(`Recomputed its figures follow from the ${old.evidence.samples.length} samples in it. Times are not measured again`);
  return EXIT.ok;
}

const isDiagnosis = (report: Report | DiagnosisReport): report is DiagnosisReport => report.body?.schema === "rewind.diagnosis/1";

/** A file that only looks like a report is the mistake of whoever gave it, and no fault of this program. */
function recountOf(report: DiagnosisReport): Recount {
  try {
    return recount(report);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError("the report does not have the shape of a diagnosis: its replays cannot be counted");
  }
}

async function verifyDiagnosis(old: DiagnosisReport, parallel: string): Promise<number> {
  if (!isIntact(old)) {
    warn("CHANGED    the diagnosis no longer matches its digests");
    return EXIT.mismatch;
  }
  say("Intact     conclusions and evidence match their digests");
  const trace = parseTrace(old.body.trace);
  if (old.body.search?.witness != null || old.body.settings.confidence !== undefined) {
    const { unfounded, needed, answers, shorter, rehearsals } = recountOf({ ...old, body: { ...old.body, trace } });
    if (unfounded.length > 0) {
      warn(oneLine(`DIFFERENT  its claim does not follow from the replays in it: ${unfounded.join("; ")}`));
      return EXIT.mismatch;
    }
    const about = old.body.settings.exact === true ? `. ${shorter.ruledOut} of ${shorter.possible} shorter traces are ruled out, by at least ${needed.shorter} ${needed.shorter === 1 ? "replay" : "agreeing replays"} each` : "";
    say(`Recounted  its claim, ${old.body.claim}, follows from its ${answers.replays} replays with an answer, on ${answers.branches} branches${about}`);
    if (rehearsals !== null) say(`           ${rehearsals.shown} of ${rehearsals.asked} rehearsals are shown by at least ${needed.claim} agreeing replays each, and so is every verdict on a repair`);
  }
  if (old.body.provider.kind !== "mock") {
    warn(`NOT RERUN  only mock runs can be run again here, and this one is ${oneLine(String(old.body.provider.label))}`);
    return EXIT.inconclusive;
  }
  const { maxRuns, maxMs, exact, confirmRuns, confidence } = old.body.settings;
  const concurrency = wholeNumber("--parallel", parallel, 1, MOST_CONCURRENT);
  // Its digests only show that nobody changed it by accident. What is run again is held to the same limits as on the command line.
  wholeNumber("the report's budget of replays", String(maxRuns), 1, 100_000);
  wholeNumber("the report's longest time", String(maxMs), 100, 86_400_000);
  wholeNumber("the report's agreeing replays behind each claim", String(confirmRuns), CONFIRMATIONS.least, CONFIRMATIONS.most);
  if (confidence !== undefined && confidence !== "strict") throw new UsageError("the report names a confidence that is not known here");
  // Whether the data is synthetic was declared for that report, and running it again cannot tell.
  const incident = { ...incidentOf(trace.incident), synthetic: old.body.incident.synthetic === true };
  const open = old.body.provider.label === ContainerLab.label ? await openContainerLab(incident, old.run.image?.reference) : openMockLab(incident);
  const { report, directory, whole } = await executeDiagnosis(incident, trace, { concurrency, maxRuns, maxMs, exact: exact === true, confirmRuns, confidence: confidence ?? "legacy", execTimeoutMs: 60_000, shown: { json: false, raw: false } }, open);
  if (!whole) return EXIT.inconclusive;
  say(`Report     ${fromHere(directory, "diagnosis.json")}`);
  const compared = compareDiagnoses(old, report);
  if (compared.result !== "not-comparable") return compare(old, report);
  warn(`NOT COMPARABLE  the report has ${old.digest}\n                a new run has ${report.digest}\n                They do not contradict each other, and they do not confirm each other either:`);
  for (const why of compared.why) warn(`                - ${why}`);
  return EXIT.inconclusive;
}

/** Compares conclusions only. Times, ids and processes differ each time. */
function compare<Body extends object>(old: { digest: string; body: Body }, now: { digest: string; body: Body }): number {
  if (now.digest === old.digest) {
    say(`Reproduced a new run gives the same digest, ${now.digest}`);
    return EXIT.ok;
  }
  warn(`DIFFERENT  the report has ${oneLine(old.digest)}\n           a new run has ${now.digest}`);
  for (const key of Object.keys(now.body) as (keyof Body)[]) {
    if (JSON.stringify(now.body[key]) !== JSON.stringify(old.body[key])) warn(`           they differ in ${oneLine(String(key))}`);
  }
  return EXIT.mismatch;
}

const shownBy = (values: Values): Shown => ({ json: values.json, raw: values["raw-log"] });

function runOptions(values: Values): RunOptions {
  return {
    candidates: resolve(values.candidates ?? OWN_CANDIDATES),
    parallel: wholeNumber("--parallel", values.parallel ?? "2", 1, 16),
    maxMs: wholeNumber("--time", values.time, 100, 86_400_000),
    timeoutMs: wholeNumber("--timeout", values.timeout ?? "10000", 100, 600_000),
    shown: shownBy(values),
  };
}

function wholeNumber(name: string, value: string, least: number, most: number): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < least || number > most) throw new UsageError(`${name} takes a whole number from ${least} to ${most}`);
  return number;
}

const readReport = (path: string): unknown => readJsonFile(path, MOST_BYTES.report);

const fromHere = (directory: string, file: string) => join(relative(process.cwd(), directory) || ".", file);

function print(json: boolean, lines: string[]): void {
  if (json) warn(lines.join("\n"));
  else say(lines.join("\n"));
}

function reportLeftovers({ left }: CleanupReceipt): boolean {
  for (const { id, why } of left) warn(oneLine(`NOT REMOVED  ${id}: ${why}`));
  return left.length > 0;
}

const COMMANDS: Readonly<Record<Command, (args: string[]) => Promise<number>>> = {
  diagnose: diagnoseCommand, reproduce: reproduceCommand, benchmark: benchmarkCommand, run, verify, view, publish, smoke, leftovers, recover, reconcile: reconcileCommand, reap: reapCommand, "scan-image": scanImageCommand, keygen, attest, stored, service,
};

async function main([command, ...args]: string[]): Promise<number> {
  const old = runtimeProblem(process.versions.node);
  if (old !== null) throw new UsageError(old);
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    say(HELP);
    return EXIT.ok;
  }
  if (!isCommand(command)) throw new UsageError(`no such command: ${command}`);
  return await COMMANDS[command](args);
}

outliveReaders();
try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  warn(`rewindlens: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = error instanceof UsageError ? EXIT.usage : EXIT.inconclusive;
}
if (unfinished) process.exitCode = EXIT.leftovers;
// All is cleaned up and closed by now. A connection the SDK is still trying to open, as to an address behind a firewall,
// would keep the process for another minute. The output is let out first, however slowly it is read.
process.stdout.write("", () => process.stderr.write("", () => setTimeout(() => process.exit(), 1000).unref()));
