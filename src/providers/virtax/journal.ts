import { randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, futimesSync, openSync, writeSync } from "node:fs";
import type { Kind } from "./sweep.ts";

/** On everything that a run with a journal makes, beside the label of the run. Its value is written nowhere but in the journal and on the cluster. */
export const OWNER_LABEL = "forklab-owner";

/** Which process a journal is of. A number alone is given again to another process sooner or later. */
export interface ProcessId {
  readonly pid: number;
  /** As the system tells it, or null where it does not. */
  readonly startedAt: string | null;
  readonly host: string;
}

export interface JournalHeader {
  readonly journal: "forklab.journal/1";
  readonly run: string;
  readonly owner: string;
  /** Which cluster, by the digest that evidence uses as well. */
  readonly apiSha256: string;
  readonly build: string;
  readonly startedAt: string;
  readonly process: ProcessId;
}

/** Something that was asked for. `run` is its label's value, since a prepared disk has another one than the machines. */
export interface Asked {
  readonly run: string;
  readonly kind: Kind;
  readonly name: string;
}

export type JournalLine = { readonly at: string } & (
  | { readonly n: number; readonly ask: Asked }
  | { readonly n: number; readonly made: string }
  | { readonly n: number; readonly refused: true }
  | { readonly n: number; readonly unanswered: true }
  /** Not on the cluster any more, or shown never to have been there. */
  | { readonly n: number; readonly gone: true }
  | { readonly closed: true }
);

/** `asked` is the state in which a process that is killed leaves its last calls, and says no more than `unanswered` does. */
export interface Entry extends Asked {
  readonly n: number;
  readonly askedAt: string;
  readonly state: "asked" | "made" | "unanswered" | "refused" | "gone";
  readonly id: string | null;
}

/** What follows from the lines of a journal, while it is written and when it is read again. */
export class Entries {
  readonly #entries = new Map<number, Entry>();
  closed = false;

  apply(line: JournalLine): void {
    if ("closed" in line) {
      this.closed = true;
      return;
    }
    if ("ask" in line) {
      if (this.#entries.has(line.n)) throw new Error(`entry ${line.n} is there twice`);
      const { run, kind, name } = line.ask;
      this.#entries.set(line.n, { n: line.n, run, kind, name, askedAt: line.at, state: "asked", id: null });
      return;
    }
    const entry = this.#entries.get(line.n);
    if (entry === undefined) throw new Error(`entry ${line.n} was never begun`);
    this.#entries.set(line.n, "made" in line ? { ...entry, state: "made", id: line.made } : { ...entry, state: "refused" in line ? "refused" : "unanswered" in line ? "unanswered" : "gone" });
  }

  /** Whatever is on the cluster, or may be. */
  open(): Entry[] {
    return [...this.#entries.values()].filter(({ state }) => state === "asked" || state === "made" || state === "unanswered");
  }
}

/** An intent, once it is written down. Each says how the call ended. */
export interface Begun {
  made(id: string): void;
  refused(): void;
  unanswered(): void;
}

/** Where the lines go. `durable` ones are on the disk when it returns, and it throws where that cannot be had. */
export type WriteLine = (line: string, durable: boolean) => void;

/**
 * Every thing that a run makes on a cluster, written down before it is asked for. A label finds what was made; only this
 * knows what may still come, and that a thing with the right label is really this run's. By itself it keeps all of that in
 * memory. `fileJournal` also keeps it for whoever comes after a run that was killed.
 */
export class Journal {
  readonly owner: string | null;
  readonly #entries = new Entries();
  readonly #write: WriteLine | undefined;
  readonly #end: (() => void) | undefined;
  #broken: string | undefined;
  #count = 0;

  constructor(kept?: { readonly owner: string; readonly write: WriteLine; readonly end?: () => void }) {
    this.owner = kept?.owner ?? null;
    this.#write = kept?.write;
    this.#end = kept?.end;
  }

  /** Has to come before the call. It throws when the intent cannot be kept, and then nothing may be asked for. */
  begin(asked: Asked): Begun {
    if (this.#entries.closed) throw new Error("this run has ended, and makes nothing more");
    if (this.#broken !== undefined) throw new Error(`what this run makes cannot be written down any more, so nothing more is made: ${this.#broken}`);
    // Two things with one name could not be told apart when an answer is lost.
    const same = this.#entries.open().find(({ run, kind, name }) => run === asked.run && kind === asked.kind && name === asked.name);
    if (same !== undefined) throw new Error(`a ${asked.kind} called ${asked.name} is still there, or may be, so no other is made`);
    const n = ++this.#count;
    if (!this.#note({ at: now(), n, ask: asked }, true)) throw new Error(`it could not be written down first, so it was not asked for: ${this.#broken}`);
    return {
      made: (id) => void this.#note({ at: now(), n, made: id }),
      refused: () => void this.#note({ at: now(), n, refused: true }),
      unanswered: () => void this.#note({ at: now(), n, unanswered: true }),
    };
  }

  /** What may be on the cluster under this label. */
  open(run?: string): Entry[] {
    return this.#entries.open().filter((entry) => run === undefined || entry.run === run);
  }

  /** The cluster lists this. So a call without an answer has made it after all. */
  seen(run: string, kind: Kind, id: string, name: string): void {
    const entry = this.open(run).find((each) => each.kind === kind && each.state !== "made" && each.name === name);
    if (entry !== undefined) this.#note({ at: now(), n: entry.n, made: id });
  }

  gone(run: string, id: string): void {
    const entry = this.open(run).find((each) => each.id === id);
    if (entry !== undefined) this.#note({ at: now(), n: entry.n, gone: true });
  }

  /** Closes the file. The journal itself is closed only when nothing is left open: otherwise `recover` still has to see to it. */
  end(): Entry[] {
    const left = this.open();
    if (left.length === 0 && !this.#entries.closed) this.#note({ at: now(), closed: true });
    this.#end?.();
    return left;
  }

  /** A line that cannot be written stops whatever would be made next, and never what is being removed. */
  #note(line: JournalLine, first = false): boolean {
    if (this.#broken === undefined) {
      try {
        this.#write?.(`${JSON.stringify(line)}\n`, first);
      } catch (error) {
        this.#broken = error instanceof Error ? error.message : String(error);
      }
    }
    if (first && this.#broken !== undefined) return false;
    this.#entries.apply(line);
    return true;
  }
}

const now = (): string => new Date().toISOString();

/** Writes all of it, however little a write takes at once. */
export function writeAll(file: number, text: string): void {
  const bytes = Buffer.from(text);
  for (let written = 0; written < bytes.length; ) written += writeSync(file, bytes, written);
}

/** How often a run that goes on says so, for a computer that cannot look at its process. */
const BEAT_MS = 60_000;

/** A journal in a new file that only its owner can read. */
export function fileJournal(path: string, header: Omit<JournalHeader, "journal" | "owner" | "startedAt">): Journal {
  const owner = randomUUID();
  const file = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  const write: WriteLine = (line, durable) => {
    writeAll(file, line);
    if (durable) fsyncSync(file);
  };
  const beat = setInterval(() => {
    try {
      futimesSync(file, new Date(), new Date());
    } catch {
      // The next line that is written says what is wrong with the file.
    }
  }, BEAT_MS).unref();
  const end = () => {
    clearInterval(beat);
    closeSync(file);
  };
  try {
    write(`${JSON.stringify({ journal: "forklab.journal/1", ...header, owner, startedAt: now() } satisfies JournalHeader)}\n`, true);
  } catch (error) {
    end();
    throw error;
  }
  return new Journal({ owner, write, end });
}
