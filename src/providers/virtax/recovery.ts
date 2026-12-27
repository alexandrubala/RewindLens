import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Client } from "virtax";
import { digestOf, sha256 } from "../../core/canonical.ts";
import { secretIn } from "../../core/secrets.ts";
import { UsageError } from "../../core/usage-error.ts";
import { asLines } from "../../core/visible.ts";
import { writeAll } from "../../core/write-all.ts";
import type { CleanupReceipt } from "../provider.ts";
import { Calls, CALL_MS, TEARDOWN_MS } from "./calls.ts";
import { chained, Entries, OWNER_LABEL, type Entry, type JournalHeader, type JournalLine, type ProcessId } from "./journal.ts";
import { carries, KINDS, lookAt, sweep, type Kind, type Labelled } from "./sweep.ts";
import { RUN_LABEL } from "./virtax-run.ts";

/** A journal larger than this is not one that a run here has written. */
const MOST_BYTES = 128 * 1024 * 1024;
/** How long a thing is asked for again that is still there after it was removed. */
const SETTLE_MS = 10_000;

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

/** Where processes are numbered apart, as in containers, the same number is another process. Null on a system without that. */
function spaceOfNumbers(): string | null {
  try {
    return process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : null;
  } catch {
    return null;
  }
}

let machine: string | null | undefined;
/**
 * Which computer this is, whatever it calls itself, or null where the system does not say, as in most containers. It is a digest, so
 * that a journal does not give the number itself away. Two computers that were made from one image can have the same number.
 */
export function thisMachine(): string | null {
  if (machine === undefined) {
    let number: string | undefined;
    try {
      number = process.platform === "linux" ? readFileSync("/etc/machine-id", "utf8").trim()
        : process.platform === "darwin" ? /"IOPlatformUUID" = "([0-9A-F-]{36})"/.exec(execFileSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { env: {}, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }))?.[1]
        : undefined;
    } catch {}
    machine = number !== undefined && number.length >= 32 ? sha256(`rewindlens machine ${number}`) : null;
  }
  return machine;
}

export const thisProcess = (): ProcessId => ({ pid: process.pid, startedAt: startOf(process.pid), host: hostname(), space: spaceOfNumbers(), machine: thisMachine() });

/**
 * Why a process may still be going, or null when it surely is not. Only this computer, asked for that very process, can say that
 * it is not. Whatever cannot be asked or told counts as going, for however long nothing was heard of it: a computer that was
 * asleep or cut off goes on where it was.
 */
export function stillGoing({ pid, startedAt, host, space, machine: on }: ProcessId): string | null {
  if (host !== hostname()) return `it was begun on another computer, ${host}, and nothing here can show that its process has ended`;
  if (typeof on === "string" && on !== thisMachine()) return `it was begun on another computer that is called ${host} as well, or on this one before its system was made anew, and nothing here can show that its process has ended`;
  if ((space ?? null) !== spaceOfNumbers()) return "it was begun in another container, and nothing here can show that its process has ended";
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return null;
  }
  const other = startOf(pid);
  if (startedAt !== null && other !== null && other !== startedAt) return null;
  return `its process, ${pid}, is still going${startedAt === null || other === null ? ", or another one that has its number" : ""}`;
}

/** The same for a run that may have been taken over. Whoever handed it over has shown there that its process is gone, and signed that. */
export const goingOn = (process: ProcessId, { taken, takenOn }: Pick<Entries, "taken" | "takenOn">): string | null =>
  taken === null ? stillGoing(process) : taken === hostname() && (takenOn === null || takenOn === thisMachine()) ? null : `it was taken over by another computer, ${taken}`;

/** Whether this very computer, and not only one of its name, has the run. Null where that is shown, or why it is not. */
export function notOfHere({ header, entries }: JournalFile): string | null {
  const on = entries.taken === null ? header.process.machine : entries.takenOn;
  return typeof on !== "string" ? "its journal does not say on which computer it was begun, beyond a name" : on !== thisMachine() ? "it was begun on another computer" : null;
}

export interface JournalFile {
  readonly path: string;
  readonly header: JournalHeader;
  readonly entries: Entries;
  /** Of the last whole line, for the next one to name. Null in a journal of the first kind, whose lines name none. */
  readonly last: string | null;
  /** The whole lines as they stand there, without those that were cut off. */
  readonly lines: readonly string[];
}

/**
 * Reads a journal, and follows no link. A last line that was cut off is what a killed process leaves, and whoever claims the
 * journal after it marks it as such. Any other damage is refused.
 */
export function readJournal(path: string): JournalFile {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const found = fstatSync(file);
    if (!found.isFile() || found.size > MOST_BYTES) throw new Error("it is no journal of a run");
    const lines = readFileSync(file, "utf8").split("\n");
    // Without its line break it was not written to the end. What it was about was then never asked for.
    lines.pop();
    const whole = lines.flatMap((line, index) => {
      if (index > 0 && line.endsWith(CUT_OFF)) return [];
      try {
        return [{ at: index + 1, text: line, is: JSON.parse(line) as unknown }];
      } catch {
        throw new Error(`line ${index + 1} is damaged`);
      }
    });
    const [first, ...rest] = whole.map(({ is }) => is);
    const header = first as JournalHeader | undefined;
    if ((header?.journal !== "forklab.journal/1" && header?.journal !== "forklab.journal/2") || typeof header.owner !== "string" || header.owner.length < 16 || typeof header.process?.pid !== "number") throw new Error("it is no journal of a run");
    const last = header.journal === "forklab.journal/1" ? null : lastOf(whole);
    const entries = new Entries();
    for (const line of rest) entries.apply(line as JournalLine);
    return { path, header, entries, last, lines: whole.map(({ text }) => text) };
  } finally {
    closeSync(file);
  }
}

/**
 * Holds each line to the one before it, and gives the digest of the last. Only of two that claim the journal at once does the second
 * not name the first, and whoever has it then goes on from either.
 */
function lastOf(whole: readonly { readonly at: number; readonly text: string; readonly is: unknown }[]): string {
  let may: string[] = [];
  for (const { at, text, is } of whole) {
    if (may.length > 0 && !may.includes((is as { prev?: unknown }).prev as string)) throw new Error(`line ${at} does not follow the one before it, so a line was changed, lost or put in`);
    may = may.length > 0 && Object.hasOwn(is as object, "claim") ? [...may, sha256(text)] : [sha256(text)];
  }
  return may.at(-1)!;
}

/** At the end of a line that was cut off, so that the next one can begin. No line of a journal ends like this by itself. */
const CUT_OFF = " CUT OFF";

export interface Unfinished {
  readonly unfinished: JournalFile[];
  readonly unreadable: { readonly name: string; readonly why: string }[];
  /** Closed, and in part on somebody's word alone. */
  readonly vouched: JournalFile[];
}

/** Every journal there, and those that nobody can read. */
export function journalsIn(directory: string): { readonly all: JournalFile[]; readonly unreadable: Unfinished["unreadable"] } {
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => name.endsWith(".jsonl")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { all: [], unreadable: [] };
    throw error;
  }
  const all: JournalFile[] = [];
  const unreadable: { name: string; why: string }[] = [];
  for (const name of names) {
    try {
      all.push(readJournal(join(directory, name)));
    } catch (error) {
      unreadable.push({ name, why: messageOf(error) });
    }
  }
  return { all, unreadable };
}

/** Every journal there that is not closed, those that nobody can read, and those that were closed on somebody's word. */
export function unfinishedIn(directory: string, { all, unreadable }: ReturnType<typeof journalsIn> = journalsIn(directory)): Unfinished {
  return { unfinished: all.filter(({ entries }) => !entries.closed), unreadable, vouched: all.filter(({ entries }) => entries.closed && entries.vouched().length > 0) };
}

interface Thing {
  readonly kind: Kind;
  readonly id: string;
  readonly name: string;
  readonly run: string;
}

/**
 * Which entry of a journal a thing is, of those that have its mark. By its id, where the journal has that. Else by its name, where
 * an intent of that name has no id: one that is open comes first. That is no guess for as long as it is the only thing there with
 * that name and mark, since a run never has two open intents of one name. With two of them it would be one: whoever copies a
 * disk may well have copied its name and its labels. So it is `disputed` then, and somebody has to say which.
 */
export function matchIn(entries: Entries, thing: Thing, marked: readonly Thing[]): Entry | "unknown" | "disputed" {
  const all = entries.all().filter(({ run, kind }) => run === thing.run && kind === thing.kind);
  const known = all.find(({ id }) => id === thing.id);
  if (known !== undefined) return known;
  const intents = all.filter(({ id, name }) => id === null && name === thing.name);
  const open = intents.filter(isOpen);
  const is = (open.length > 0 ? open : intents).at(-1);
  if (is === undefined) return "unknown";
  return rivalsOf(all, thing, marked) > 1 ? "disputed" : is;
}
const rivalsOf = (all: readonly Entry[], thing: Thing, marked: readonly Thing[]): number =>
  new Set(marked.filter(({ id, run, kind, name }) => run === thing.run && kind === thing.kind && name === thing.name && !all.some((entry) => entry.id === id)).map(({ id }) => id)).size;
export const isOpen = ({ state }: Entry): boolean => state === "asked" || state === "made" || state === "unanswered";

export interface Plan {
  readonly run: string;
  readonly apiSha256: string;
  /**
   * In the journal, on the cluster, and with both labels. Nothing else is ever removed. `late` ones came after the journal had
   * called them gone, refused or never made. `adopted` ones are there because somebody has named them, and for no other reason.
   */
  readonly remove: readonly (Thing & { readonly late?: true; readonly adopted?: true })[];
  /** In the journal as made, and not on the cluster any more, which was asked for each by its id. */
  readonly gone: readonly Thing[];
  /**
   * Asked for without an answer, and not listed. It may never have been made and it may still come: Virtax documents no time after
   * which a call does nothing any more, and its events name no names. So this stays open, however long ago it was.
   */
  readonly unseen: readonly (Omit<Thing, "id"> & { readonly askedAt: string })[];
  /** With the label of the run, and not vouched for by its journal, or made by it and without its labels now. They stay. */
  readonly stays: readonly (Thing & { readonly why: string })[];
}

/** Says yes to exactly this plan. */
export const digestOfPlan = (plan: Plan): string => digestOf(plan);

const callsFor = (budgetMs: number) => new Calls({ callMs: CALL_MS, retryMs: 10_000, budgetMs });

/** Refuses a run that is going on, or may be, and one on another cluster. */
export function assertRecoverable({ header, entries }: JournalFile, apiSha256: string): void {
  // Its own word that it asks for nothing more is as good as its end. Without that, the process has to be shown to be gone.
  if (entries.handed !== null) throw new UsageError(`run ${header.run} was handed over to ${entries.handed}, and only there it is recovered. Nothing was looked at or removed`);
  const going = entries.ended ? null : goingOn(header.process, entries);
  if (going !== null) throw new UsageError(`run ${header.run} may not be over: ${going}. Nothing was looked at or removed`);
  if (header.apiSha256 !== apiSha256) throw new UsageError(`run ${header.run} was on another cluster than the one at VIRTAX_API. Nothing was looked at or removed`);
}

export interface PlanOptions {
  /** Ids of things that would stay, though they have the mark of the journal. Whoever names them says that they are of this run. */
  readonly adopt?: readonly string[] | undefined;
  readonly budgetMs?: number | undefined;
}

/**
 * Compares the journal with what the cluster says, by its lists and thing by thing. It only asks. A journal that is closed is
 * compared as well: a call that nobody waits for any more can still be done, and then there is something that it calls gone.
 */
export async function planFor({ header, entries }: JournalFile, client: Client, { adopt = [], budgetMs = TEARDOWN_MS }: PlanOptions = {}): Promise<Plan> {
  const calls = callsFor(budgetMs);
  const open = entries.open();
  const remove: Plan["remove"][number][] = [];
  const named = new Set(adopt);
  const gone: Thing[] = [];
  const stays: (Thing & { why: string })[] = [];
  const found = new Set<Entry>();
  for (const run of [...new Set([header.run, ...entries.all().map((entry) => entry.run)])].sort()) {
    const labels = { [RUN_LABEL]: run };
    const lists: Readonly<Record<Kind, () => Promise<Labelled[]>>> = {
      machine: () => client.machine.list({ labels }),
      point: () => client.point.list({ labels }),
      disk: () => client.disk.list({ labels }),
      network: () => client.network.list({ labels }),
    };
    for (const kind of KINDS) {
      const listed = (await calls.ask(`${kind}.list`, lists[kind])).filter(({ labels: on }) => on?.[RUN_LABEL] === run);
      const thingOf = ({ id, name = "" }: Labelled): Thing => ({ kind, id, name, run });
      const marked = listed.filter(({ labels: on, frozen }) => on?.[OWNER_LABEL] === header.owner && frozen !== true).map(thingOf);
      for (const each of listed) {
        const thing = thingOf(each);
        const entry = matchIn(entries, thing, marked);
        if (typeof entry === "object" && entry.id === thing.id) found.add(entry);
        if (each.labels?.[OWNER_LABEL] !== header.owner) stays.push({ ...thing, why: UNMARKED });
        else if (each.frozen === true) stays.push({ ...thing, why: FROZEN });
        else if (typeof entry === "object") {
          found.add(entry);
          remove.push({ ...thing, ...(isOpen(entry) ? {} : { late: true }) });
        } else if (named.has(thing.id)) remove.push({ ...thing, adopted: true });
        else stays.push({ ...thing, why: entry === "unknown" ? "the journal does not know it" : `${rivalsOf(entries.all(), thing, marked)} things have this name and mark, and one of them was asked for. Which one, nobody here can tell` });
      }
    }
  }
  // A list that lacks something does not show that it is gone. If the cluster cannot be asked for one of these, there is no plan.
  for (const { kind, id, name, run } of open.filter((entry) => !found.has(entry))) {
    if (id === null) continue;
    const thing: Thing = { kind, id, name, run };
    const there = await lookAt(client, calls, { kind, id });
    if (there === null) gone.push(thing);
    else if (!carries(there, { [RUN_LABEL]: run, [OWNER_LABEL]: header.owner })) stays.push({ ...thing, why: "the run made it, and it does not carry the labels of the run any more" });
    else if (there.frozen === true) stays.push({ ...thing, why: FROZEN });
    else remove.push(thing);
  }
  for (const id of named) {
    const stay = stays.find((thing) => thing.id === id);
    if (stay !== undefined) throw new UsageError(`${id} is not adopted: ${stay.why}. Nothing was removed`);
    if (!remove.some((thing) => thing.id === id && thing.adopted === true)) throw new UsageError(`there is no ${id} among what stays of run ${header.run}, so there is nothing to adopt. Nothing was removed`);
  }
  const byId = (one: { id: string }, other: { id: string }) => (one.id < other.id ? -1 : 1);
  return {
    run: header.run,
    apiSha256: header.apiSha256,
    remove: KINDS.flatMap((kind) => remove.filter((thing) => thing.kind === kind).sort(byId)),
    gone: gone.sort(byId),
    unseen: open.flatMap((entry) => (entry.id === null && !found.has(entry) ? [{ kind: entry.kind, name: entry.name, run: entry.run, askedAt: entry.askedAt }] : [])),
    stays: stays.sort(byId),
  };
}

const UNMARKED = "it does not carry the mark of this run's journal";
const FROZEN = "it is frozen, and goes with the point that holds it";

/** What was confirmed is not what there is now. */
export class PlanChanged extends UsageError {
  constructor(plan: Plan) {
    super(`nothing was removed, since this is not the plan that was confirmed. As it is now:\n${formatPlan(plan)}`);
  }
}

export interface Confirmed {
  readonly path: string;
  /** Of the plan that somebody has read. */
  readonly digest: string;
  readonly apiSha256: string;
  readonly client: Client;
  /** How somebody knows that what the plan calls unseen was never made and never will be. */
  readonly notMade?: string | undefined;
  /** As in the plan that was read. */
  readonly adopt?: readonly string[] | undefined;
  /** Asked once more when the journal is claimed and the plan is still the same, before the first thing is removed. It throws to stop it. */
  readonly stillMine?: (() => void) | undefined;
  /** Brings the second copy of the journal up to the first, while it is claimed. It says why it could not, or null. */
  readonly bringUp?: ((path: string) => string | null) | undefined;
  /** For the plan, and again for the removal. */
  readonly budgetMs?: number | undefined;
  readonly waitMs?: number;
  readonly settleMs?: number;
}

export interface Recovered extends CleanupReceipt {
  readonly wanted: number;
  readonly vouched: number;
  /** Labelled with the run and not touched. */
  readonly stays: Plan["stays"];
  readonly closed: boolean;
  /** Why the second copy of the journal has not all that the first has, or null. */
  readonly uncopied: string | null;
}

/**
 * Removes what the plan names and nothing else, and writes into the journal what is gone. One at a time may do so: the journal is
 * claimed first, and then read and compared with the cluster once more, since somebody else may have been at it meanwhile. It is
 * closed only when the cluster has said of each thing that it is gone, and nothing may still come. What came late is written down as
 * being there before it is removed, so that whoever is killed in between leaves a journal that is open.
 */
export async function carryOut({ path, digest, apiSha256, client, notMade, adopt, stillMine, bringUp, budgetMs = TEARDOWN_MS, waitMs = 120_000, settleMs = SETTLE_MS }: Confirmed): Promise<Recovered> {
  if (notMade !== undefined) assertEvidence(notMade);
  assertRecoverable(readJournal(path), apiSha256);
  const token = claim(path);
  try {
    const journal = readJournal(path);
    const { header, entries } = journal;
    assertRecoverable(journal, apiSha256);
    const plan = await planFor(journal, client, { adopt, budgetMs });
    if (entries.closed && plan.remove.length === 0) throw new UsageError(`run ${header.run} was finished, and nothing that came since can be told to be of it. Nothing was removed`);
    if (digestOfPlan(plan) !== digest) throw new PlanChanged(plan);
    if (notMade !== undefined && plan.unseen.length === 0) throw new UsageError("--not-made is for what was asked for without an answer, and this plan has none of that. Nothing was removed");

    stillMine?.();

    const written = new Date().toISOString();
    let next = Math.max(0, ...entries.all().map(({ n }) => n));
    const there = plan.remove.flatMap(({ kind, id, name, run, late, adopted }): JournalLine[] => {
      if (late !== true && adopted !== true) return [];
      const intents = entries.all().filter((each) => each.run === run && each.kind === kind && (each.id === id || (each.id === null && each.name === name)));
      const is = intents.find((each) => each.id === id) ?? intents.filter(isOpen).at(-1) ?? intents.at(-1);
      const line: JournalLine = is === undefined ? { at: written, n: ++next, adopted: { run, kind, name }, id } : { at: written, n: is.n, back: id };
      // At once, so that the next one of the same name is not taken for the same intent.
      entries.apply(line);
      return [line];
    });
    if (there.length > 0) append(path, there);

    const calls = callsFor(budgetMs);
    const ids = new Set(plan.remove.map(({ id }) => id));
    const held = plan.stays.filter(({ why }) => why === FROZEN);
    const over = new Set(plan.gone.map(({ id }) => id));
    const removed: string[] = [];
    const left: CleanupReceipt["left"] = [];
    for (const run of new Set([...plan.remove, ...held].map((thing) => thing.run))) {
      const known = [...plan.remove, ...held].filter((thing) => thing.run === run);
      const receipt = await sweep({ client, calls, labels: { [RUN_LABEL]: run, [OWNER_LABEL]: header.owner }, waitMs, settleMs, known }, (_, { id }) => ids.has(id));
      for (const id of [...receipt.removed, ...receipt.gone]) over.add(id);
      removed.push(...receipt.removed);
      left.push(...receipt.left);
    }
    const at = new Date().toISOString();
    const lines = entries.open().flatMap(({ n, id, kind, run, name }): JournalLine[] => {
      const thing = id ?? plan.remove.find((each) => each.kind === kind && each.run === run && each.name === name)?.id;
      if (thing === undefined) return notMade === undefined ? [] : [{ at, n, vouched: notMade }];
      return over.has(thing) ? [...(id === null ? [{ at, n, made: thing }] : []), { at, n, gone: true }] : [];
    });
    for (const line of lines) entries.apply(line);
    const settled = left.length === 0 && entries.open().length === 0;
    append(path, settled ? [...lines, { at, closed: true }] : lines);
    return {
      removed, left, wanted: ids.size, closed: settled, stays: plan.stays.filter(({ why }) => why !== FROZEN),
      vouched: lines.filter((line) => "vouched" in line).length, uncopied: bringUp?.(path) ?? null,
    };
  } finally {
    release(path, token);
  }
}

/** It is somebody's word for what nobody can check here. So it has to say something, and it is kept. */
function assertEvidence(text: string): void {
  if (text.trim().length < 20 || text.length > 2000 || /[\p{Cc}\p{Cs}]/u.test(text)) {
    throw new UsageError("--not-made takes, in one line of 20 to 2000 characters, how you know that the cluster never made it and never will. That it was long ago does not show it. Nothing was removed");
  }
  const why = secretIn(text);
  if (why !== null) throw new UsageError(`what was given for --not-made ${why}, and it would be kept. Nothing was removed`);
}

/**
 * Takes the journal for this process, or refuses. The claim is a line in the journal that names the one it follows, and lines are
 * only ever added. So of two that come at once both see in the file who was first, and no claim is taken from a process that may
 * still be going.
 */
export function claim(path: string): string {
  const { header, entries: { holder } } = readJournal(path);
  const going = holder === null ? null : stillGoing(holder.by);
  if (going !== null) throw new UsageError(`run ${header.run} is being recovered already, or may be: ${going}. Nothing was looked at or removed`);
  const token = randomUUID();
  append(path, [{ at: new Date().toISOString(), claim: token, after: holder?.token ?? null, by: thisProcess() }]);
  if (readJournal(path).entries.holder?.token !== token) throw new UsageError(`another process began to recover run ${header.run} a moment before this one. Nothing was looked at or removed`);
  return token;
}

/** Where it cannot be written, the claim ends with this process. */
export function release(path: string, token: string): void {
  try {
    append(path, [{ at: new Date().toISOString(), released: token }]);
  } catch {
    // What went wrong with the file has been said by whatever was written before.
  }
}

/** Only ever adds. Something may be adding to the file at the same moment, so nothing is cut from it. */
export function append(path: string, lines: readonly JournalLine[]): void {
  let { last } = readJournal(path);
  addLines(path, lines.map((line) => {
    const text = last === null ? JSON.stringify(line) : chained(JSON.stringify(line), last);
    if (last !== null) last = sha256(text);
    return text;
  }));
}

export function addLines(path: string, texts: readonly string[], sync: (file: number) => void = fsyncSync): void {
  const file = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW);
  try {
    const cut = readFileSync(file).at(-1) === 10 ? "" : `${CUT_OFF}\n`;
    writeAll(file, `${cut}${texts.map((text) => `${text}\n`).join("")}`);
    sync(file);
  } finally {
    closeSync(file);
  }
}

export function formatUnfinished({ unfinished, unreadable, vouched }: Unfinished, apiSha256: string | null): string {
  const onWord = vouched.map(({ header, entries }) => `${header.run}  closed, with ${entries.vouched().length} asked for without an answer and called never made on somebody's word, which its journal has`);
  if (unfinished.length + unreadable.length === 0) return asLines(["Every run that made something on a cluster from here has seen it removed", ...onWord]);
  return asLines([
    ...unfinished.map(({ header, entries }) => {
      const open = entries.open();
      const made = open.filter(({ id }) => id !== null).length;
      const cluster = apiSha256 === null ? "" : header.apiSha256 === apiSha256 ? ", on this cluster" : ", on another cluster than the one at VIRTAX_API";
      const going = entries.handed !== null ? `it was handed over to ${entries.handed}` : entries.ended ? null : goingOn(header.process, entries);
      const held = entries.holder === null ? null : stillGoing(entries.holder.by);
      return `${header.run}  ${made} made and not seen removed, ${open.length - made} asked for without an answer${cluster}${going === null ? "" : `. IT MAY STILL BE GOING: ${going}`}${held === null ? "" : `. IT IS BEING RECOVERED, or may be: ${held}`}`;
    }),
    ...unreadable.map(({ name, why }) => `${name}  cannot be read, so it says nothing about what is on a cluster: ${why}`),
    ...onWord,
    "Nothing was asked of a cluster, and nothing was removed. To see what is there of one of them: node src/cli.ts recover <run>",
  ]);
}

export function formatPlan(plan: Plan): string {
  const row = ({ kind, name }: { kind: Kind; name: string }, id = "") => `  ${kind.padEnd(7)}  ${id === "" ? "" : `${id}  `}${name}`;
  const part = (title: string, rows: readonly string[]) => (rows.length === 0 ? [] : [title, ...rows]);
  const adopted = plan.remove.filter((thing) => thing.adopted).map(({ id }) => id).join(",");
  const command = `  node src/cli.ts recover ${plan.run}${adopted === "" ? "" : ` --adopt ${adopted}`} --confirm ${digestOfPlan(plan)}`;
  return asLines([
    `Run        ${plan.run}`,
    ...part("Would be removed. Its journal knows each of these, and each has the mark of that journal", plan.remove.map((thing) => row(thing, thing.id))),
    ...part("Among these, there now though the run is over. It came after its journal had called it gone, refused or never made", plan.remove.filter(({ late }) => late).map((thing) => row(thing, thing.id))),
    ...part("Among these, only because you have named it. The journal does not say that it is of this run", plan.remove.filter(({ adopted }) => adopted).map((thing) => row(thing, thing.id))),
    ...part("Gone already: the cluster was asked for each by its id, and has none such", plan.gone.map((thing) => row(thing, thing.id))),
    ...part("Asked for without an answer, and not there. It may never have been made, and it may still come. This stays open, however long ago it was", plan.unseen.map((thing) => `${row(thing)}  asked for at ${thing.askedAt}`)),
    ...part("Stays, whatever is confirmed", plan.stays.map((thing) => `${row(thing, thing.id)}: ${thing.why}`)),
    ...(plan.remove.length + plan.gone.length === 0 && plan.unseen.length > 0 ? ["Nothing was removed, and there is nothing to remove."] : ["Nothing was removed. To remove what is named above as such, and nothing else:", command]),
    ...(plan.unseen.length === 0 ? [] : ["Only if you can show that what had no answer was never made and never will be, as from the cluster's own records, its journal takes your word for it, and keeps it:", `${command} --not-made "<how you know>"`]),
  ]);
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
