import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, ftruncateSync, fsyncSync, openSync, readFileSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Client } from "virtax";
import { digestOf } from "../../core/canonical.ts";
import { UsageError } from "../../core/usage-error.ts";
import { asLines } from "../../core/visible.ts";
import { writeAll } from "../../core/write-all.ts";
import type { CleanupReceipt } from "../provider.ts";
import { Calls, CALL_MS, TEARDOWN_MS } from "./calls.ts";
import { Entries, OWNER_LABEL, type Entry, type JournalHeader, type JournalLine, type ProcessId } from "./journal.ts";
import { sweep, type Kind, type Labelled } from "./sweep.ts";
import { RUN_LABEL } from "./virtax-run.ts";

/** A journal larger than this is not one that a run here has written. */
const MOST_BYTES = 128 * 1024 * 1024;
/** After this, a call that never got an answer is taken for one that will do nothing any more. That is a guess, and `formatPlan` says so. */
const SETTLED_MS = 60 * 60 * 1000;
/** A run on another computer touches its journal every minute, and counts as ended after this long without. */
const SILENT_MS = 60 * 60 * 1000;

/** When a process began, in words that are the same each time it is asked. Null when there is no such process, or no telling. */
export function startOf(pid: number): string | null {
  try {
    if (process.platform === "linux") {
      // The name, which stands in brackets, can hold anything. The 20th word after it counts from when the computer was started.
      const words = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ");
      return `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()} ${words[19]}`;
    }
    const { PATH = "" } = process.env;
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { env: { PATH, LC_ALL: "C", TZ: "UTC" }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() || null;
  } catch {
    return null;
  }
}

export const thisProcess = (): ProcessId => ({ pid: process.pid, startedAt: startOf(process.pid), host: hostname() });

/** Why the process of a journal may still be going, or null when it surely is not. Whatever cannot be told counts as going. */
export function stillGoing({ pid, startedAt, host }: ProcessId, touchedAt: Date, now = new Date()): string | null {
  if (host !== hostname()) {
    const silent = now.getTime() - touchedAt.getTime();
    return silent >= SILENT_MS ? null : `it was begun on another computer, ${host}, and gave a sign of life less than an hour ago`;
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return null;
  }
  const other = startOf(pid);
  if (startedAt !== null && other !== null && other !== startedAt) return null;
  return `its process, ${pid}, is still going${startedAt === null || other === null ? ", or another one that has its number" : ""}`;
}

export interface JournalFile {
  readonly path: string;
  readonly header: JournalHeader;
  readonly entries: Entries;
  readonly touchedAt: Date;
}

/** Reads a journal, and follows no link. A last line that was cut off is what a killed process leaves. Any other damage is refused. */
export function readJournal(path: string): JournalFile {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const found = fstatSync(file);
    if (!found.isFile() || found.size > MOST_BYTES) throw new Error("it is no journal of a run");
    const lines = readFileSync(file, "utf8").split("\n");
    // Without its line break it was not written to the end. What it was about was then never asked for.
    lines.pop();
    const [first, ...rest] = lines.map((line, index) => {
      try {
        return JSON.parse(line) as unknown;
      } catch {
        throw new Error(`line ${index + 1} is damaged`);
      }
    });
    const header = first as JournalHeader | undefined;
    if (header?.journal !== "forklab.journal/1" || typeof header.owner !== "string" || header.owner.length < 16 || typeof header.process?.pid !== "number") throw new Error("it is no journal of a run");
    const entries = new Entries();
    for (const line of rest) entries.apply(line as JournalLine);
    return { path, header, entries, touchedAt: found.mtime };
  } finally {
    closeSync(file);
  }
}

/** Every journal there that is not closed, and those that nobody can read. */
export function unfinishedIn(directory: string): { readonly unfinished: JournalFile[]; readonly unreadable: { readonly name: string; readonly why: string }[] } {
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => name.endsWith(".jsonl")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { unfinished: [], unreadable: [] };
    throw error;
  }
  const unfinished: JournalFile[] = [];
  const unreadable: { name: string; why: string }[] = [];
  for (const name of names) {
    try {
      const journal = readJournal(join(directory, name));
      if (!journal.entries.closed) unfinished.push(journal);
    } catch (error) {
      unreadable.push({ name, why: messageOf(error) });
    }
  }
  return { unfinished, unreadable };
}

interface Thing {
  readonly kind: Kind;
  readonly id: string;
  readonly name: string;
  readonly run: string;
}

export interface Plan {
  readonly run: string;
  readonly apiSha256: string;
  /** In the journal, on the cluster, and with both labels. Nothing else is ever removed. */
  readonly remove: readonly Thing[];
  /** In the journal as made, and not on the cluster any more. */
  readonly gone: readonly Thing[];
  /** Asked for without an answer, and not on the cluster. */
  readonly unseen: readonly (Omit<Thing, "id"> & { readonly askedAt: string; readonly settled: boolean })[];
  /** With the label of the run, and not known to its journal. They stay. */
  readonly stays: readonly (Thing & { readonly why: string })[];
}

/** Says yes to exactly this plan. */
export const digestOfPlan = (plan: Plan): string => digestOf(plan);

const KINDS = ["machine", "point", "disk", "network"] as const;

const callsFor = (budgetMs: number) => new Calls({ callMs: CALL_MS, retryMs: 10_000, budgetMs });

/** Refuses a run that is going on, and one on another cluster. */
export function assertRecoverable({ header, touchedAt }: JournalFile, apiSha256: string): void {
  const going = stillGoing(header.process, touchedAt);
  if (going !== null) throw new UsageError(`run ${header.run} may not be over: ${going}. Nothing was looked at or removed`);
  if (header.apiSha256 !== apiSha256) throw new UsageError(`run ${header.run} was on another cluster than the one at VIRTAX_API. Nothing was looked at or removed`);
}

/** Compares the journal with what the cluster lists. It only asks. */
export async function planFor({ header, entries }: JournalFile, client: Client, now = new Date()): Promise<Plan> {
  const calls = callsFor(TEARDOWN_MS);
  const open = entries.open();
  const remove: Thing[] = [];
  const stays: (Thing & { why: string })[] = [];
  const found = new Set<Entry>();
  for (const run of [...new Set([header.run, ...open.map((entry) => entry.run)])].sort()) {
    const labels = { [RUN_LABEL]: run };
    const lists: Readonly<Record<Kind, () => Promise<Labelled[]>>> = {
      machine: () => client.machine.list({ labels }),
      point: () => client.point.list({ labels }),
      disk: () => client.disk.list({ labels }),
      network: () => client.network.list({ labels }),
    };
    for (const kind of KINDS) {
      for (const { id, name = "", labels: on, frozen } of await calls.ask(`${kind}.list`, lists[kind])) {
        if (on?.[RUN_LABEL] !== run) continue;
        const thing: Thing = { kind, id, name, run };
        // By its id where there is one, and by its name where the answer was lost.
        const entry = open.find((each) => each.run === run && each.kind === kind && (each.id === null ? each.name === name : each.id === id));
        if (frozen === true) stays.push({ ...thing, why: "it is frozen, and goes with the point that holds it" });
        else if (on[OWNER_LABEL] !== header.owner) stays.push({ ...thing, why: "it does not carry the mark of this run's journal" });
        else if (entry === undefined) stays.push({ ...thing, why: "the journal does not know it" });
        else {
          found.add(entry);
          remove.push(thing);
        }
      }
    }
  }
  const missing = open.filter((entry) => !found.has(entry));
  const byId = (one: { id: string }, other: { id: string }) => (one.id < other.id ? -1 : 1);
  return {
    run: header.run,
    apiSha256: header.apiSha256,
    remove: KINDS.flatMap((kind) => remove.filter((thing) => thing.kind === kind).sort(byId)),
    gone: missing.flatMap(({ kind, id, name, run }) => (id === null ? [] : [{ kind, id, name, run }])),
    unseen: missing.flatMap(({ kind, id, name, run, askedAt }) => (id === null ? [{ kind, name, run, askedAt, settled: now.getTime() - Date.parse(askedAt) >= SETTLED_MS }] : [])),
    stays: stays.sort(byId),
  };
}

/**
 * Removes what the plan names and nothing else, and writes into the journal what is gone. The journal is closed only when
 * nothing is left and nothing may still come.
 */
export async function carryOut(plan: Plan, journal: JournalFile, client: Client, waitMs = 120_000): Promise<CleanupReceipt & { readonly closed: boolean }> {
  const { header, entries, path } = journal;
  const calls = callsFor(TEARDOWN_MS);
  const wanted = new Set(plan.remove.map(({ id }) => id));
  const removed: string[] = [];
  const left: CleanupReceipt["left"] = [];
  for (const run of new Set(plan.remove.map((thing) => thing.run))) {
    const receipt = await sweep({ client, calls, labels: { [RUN_LABEL]: run, [OWNER_LABEL]: header.owner }, waitMs }, (_, { id }) => wanted.has(id));
    removed.push(...receipt.removed);
    left.push(...receipt.left);
  }
  const over = new Set([...removed, ...plan.gone.map(({ id }) => id)]);
  const settled = plan.unseen.filter((each) => each.settled);
  const at = new Date().toISOString();
  const lines: JournalLine[] = entries.open().flatMap((entry): JournalLine[] => {
    const thing = plan.remove.find(({ id, kind, run, name }) => (entry.id === null ? kind === entry.kind && run === entry.run && name === entry.name : id === entry.id));
    if (over.has(entry.id ?? thing?.id ?? "")) return [{ at, n: entry.n, gone: true }];
    return thing === undefined && settled.some(({ kind, run, name }) => kind === entry.kind && run === entry.run && name === entry.name) ? [{ at, n: entry.n, gone: true }] : [];
  });
  const closed = left.length === 0 && lines.length === entries.open().length;
  append(path, closed ? [...lines, { at, closed: true }] : lines);
  return { removed, left, closed };
}

function append(path: string, lines: readonly JournalLine[]): void {
  const file = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW);
  try {
    // A line that was cut off would run into the next one.
    const text = readFileSync(file);
    ftruncateSync(file, text.lastIndexOf(10) + 1);
    writeAll(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

export function formatUnfinished({ unfinished, unreadable }: ReturnType<typeof unfinishedIn>, apiSha256: string | null): string {
  if (unfinished.length + unreadable.length === 0) return "Every run that made something on a cluster from here has seen it removed";
  return asLines([
    ...unfinished.map(({ header, entries, touchedAt }) => {
      const open = entries.open();
      const made = open.filter(({ state }) => state === "made").length;
      const cluster = apiSha256 === null ? "" : header.apiSha256 === apiSha256 ? ", on this cluster" : ", on another cluster than the one at VIRTAX_API";
      return `${header.run}  ${made} made and not seen removed, ${open.length - made} asked for without an answer${cluster}${stillGoing(header.process, touchedAt) === null ? "" : ". IT MAY STILL BE GOING"}`;
    }),
    ...unreadable.map(({ name, why }) => `${name}  cannot be read, so it says nothing about what is on a cluster: ${why}`),
    "Nothing was asked of a cluster, and nothing was removed. To see what is there of one of them: node src/cli.ts recover <run>",
  ]);
}

export function formatPlan(plan: Plan): string {
  const row = ({ kind, name }: { kind: Kind; name: string }, id = "") => `  ${kind.padEnd(7)}  ${id === "" ? "" : `${id}  `}${name}`;
  const part = (title: string, rows: readonly string[]) => (rows.length === 0 ? [] : [title, ...rows]);
  return asLines([
    `Run        ${plan.run}`,
    ...part("Would be removed. Its journal knows each of these, and each has the mark of that journal", plan.remove.map((thing) => row(thing, thing.id))),
    ...part("Gone already", plan.gone.map((thing) => row(thing, thing.id))),
    ...part("Asked for without an answer, and not there", plan.unseen.map((thing) => `${row(thing)}  asked for at ${thing.askedAt}${thing.settled ? ", so long ago that it is not expected any more" : ". It may still come, so ask again in an hour"}`)),
    ...part("Stays, whatever is confirmed", plan.stays.map((thing) => `${row(thing, thing.id)}: ${thing.why}`)),
    "Nothing was removed. To remove what is named above as such, and nothing else:",
    `  node src/cli.ts recover ${plan.run} --confirm ${digestOfPlan(plan)}`,
  ]);
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
