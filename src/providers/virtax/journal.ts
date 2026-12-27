import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { sha256 } from "../../core/canonical.ts";
import { writeAll } from "../../core/write-all.ts";
import type { Kind } from "./sweep.ts";

/** On everything that a run with a journal makes, beside the label of the run. Its value is written nowhere but in the journal and on the cluster. */
export const OWNER_LABEL = "forklab-owner";

/** Which process a journal is of. A number alone is given again to another process sooner or later. */
export interface ProcessId {
  readonly pid: number;
  /** As the system tells it, or null where it does not. */
  readonly startedAt: string | null;
  readonly host: string;
  /** In which space its number counts, on a system where containers have such spaces of their own, and null elsewhere. */
  readonly space: string | null;
  /** Of the computer, by a digest of the number that its system has for it. Two can have one name. Left out by earlier versions, and null where it has none. */
  readonly machine?: string | null;
}

export interface JournalHeader {
  /** In the second kind each line names the one before it by its digest, so that a line that was lost or changed is noticed. */
  readonly journal: "forklab.journal/1" | "forklab.journal/2";
  readonly run: string;
  readonly owner: string;
  /** Which cluster, by the digest that evidence uses as well. */
  readonly apiSha256: string;
  readonly build: string;
  readonly startedAt: string;
  readonly process: ProcessId;
  /** Whether there is a second copy in another place. Whoever has only this one then knows that it was not held against that. */
  readonly copied?: true;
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
  /** The cluster was asked for this very thing by its id, and said that there is none. */
  | { readonly n: number; readonly gone: true }
  /** Never seen, and never made by somebody's word, which stands here with what they gave as evidence. It is not the same as `gone`. */
  | { readonly n: number; readonly vouched: string }
  /** It is on the cluster, though this journal had called it gone, refused or never made. So it is open again, whatever was closed. */
  | { readonly n: number; readonly back: string }
  /** Never asked for here as far as the journal knows. It has the journal's mark, and somebody has named it by its id. */
  | { readonly n: number; readonly adopted: Asked; readonly id: string }
  /** The run's own word that it asks for nothing more, while something is still open. */
  | { readonly ended: true }
  | { readonly closed: true }
  /** Somebody recovers the run, in the place of `after`. Of two that name the same one, the first in the file has it. */
  | { readonly claim: string; readonly after: string | null; readonly by: ProcessId }
  | { readonly released: string }
  /** From here on only the computer of this name may recover the run. */
  | { readonly handed: string }
  /** The one that it was handed to has it now, after it has looked at who signed that. */
  | { readonly taken: string; readonly keyId: string; readonly machine?: string | null }
);

/** `asked` is the state in which a process that is killed leaves its last calls, and says no more than `unanswered` does. */
export interface Entry extends Asked {
  readonly n: number;
  readonly askedAt: string;
  readonly state: "asked" | "made" | "unanswered" | "refused" | "gone" | "vouched";
  readonly id: string | null;
}

/** What follows from the lines of a journal, while it is written and when it is read again. */
export class Entries {
  readonly #entries = new Map<number, Entry>();
  #closed = false;
  #ended = false;
  #holder: { readonly token: string; readonly by: ProcessId } | null = null;
  #handed: string | null = null;
  #taken: string | null = null;
  #takenOn: string | null = null;

  /** Whether nothing is open. A journal that calls itself closed over something open is not. */
  get closed(): boolean {
    return this.#closed && this.open().length === 0;
  }

  /** Whether the run has said that it asks for nothing more. */
  get ended(): boolean {
    return this.#ended || this.#closed;
  }

  /** Who recovers the run, or did so when it was killed. */
  get holder(): { readonly token: string; readonly by: ProcessId } | null {
    return this.#holder;
  }

  /** The computer that the run was handed to, and that has not taken it as far as this journal says. */
  get handed(): string | null {
    return this.#handed;
  }

  /** The computer that has taken the run over from the one that began it. */
  get taken(): string | null {
    return this.#taken;
  }

  /** Which computer that was, beyond its name, or null where it did not say. */
  get takenOn(): string | null {
    return this.#takenOn;
  }

  apply(line: JournalLine): void {
    if ("handed" in line) {
      this.#handed = line.handed;
      return;
    }
    if ("taken" in line) {
      if (line.taken !== this.#handed) throw new Error("it was taken over by a computer that it was not handed to");
      this.#taken = line.taken;
      this.#takenOn = line.machine ?? null;
      this.#handed = null;
      return;
    }
    if ("closed" in line) {
      this.#closed = true;
      return;
    }
    if ("ended" in line) {
      this.#ended = true;
      return;
    }
    if ("claim" in line) {
      if (line.after === (this.#holder?.token ?? null)) this.#holder = { token: line.claim, by: line.by };
      return;
    }
    if ("released" in line) {
      if (line.released === this.#holder?.token) this.#holder = null;
      return;
    }
    if ("ask" in line) {
      if (this.#entries.has(line.n)) throw new Error(`entry ${line.n} is there twice`);
      const { run, kind, name } = line.ask;
      this.#entries.set(line.n, { n: line.n, run, kind, name, askedAt: line.at, state: "asked", id: null });
      return;
    }
    if ("adopted" in line) {
      if (this.#entries.has(line.n)) throw new Error(`entry ${line.n} is there twice`);
      const { run, kind, name } = line.adopted;
      this.#entries.set(line.n, { n: line.n, run, kind, name, askedAt: line.at, state: "made", id: line.id });
      return;
    }
    const entry = this.#entries.get(line.n);
    if (entry === undefined) throw new Error(`entry ${line.n} was never begun`);
    // An answer that comes after the thing was found and removed makes nothing of it again.
    if ("made" in line && entry.state === "gone" && entry.id === line.made) return;
    if ("back" in line) {
      if (entry.id !== null && entry.id !== line.back) throw new Error(`entry ${line.n} is about another thing`);
      this.#entries.set(line.n, { ...entry, state: "made", id: line.back });
      return;
    }
    // What nobody ever saw cannot be seen to be gone, however long ago it was asked for.
    if ("gone" in line && entry.id === null) return;
    this.#entries.set(line.n, "made" in line ? { ...entry, state: "made", id: line.made } : { ...entry, state: "refused" in line ? "refused" : "unanswered" in line ? "unanswered" : "vouched" in line ? "vouched" : "gone" });
  }

  /** All that was ever asked for, whatever became of it. */
  all(): Entry[] {
    return [...this.#entries.values()];
  }

  /** What was closed on somebody's word alone. */
  vouched(): Entry[] {
    return [...this.#entries.values()].filter(({ state }) => state === "vouched");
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
 * memory, which is for tests. `fileJournal` also keeps it for whoever comes after a run that was killed, and no run on a real
 * cluster begins without that.
 */
export class Journal {
  readonly owner: string | null;
  /** The file it is in, or null for one that ends with its process. */
  readonly path: string | null;
  readonly #entries = new Entries();
  readonly #write: WriteLine | undefined;
  readonly #end: (() => void) | undefined;
  #broken: string | undefined;
  #over = false;
  #count = 0;

  constructor(kept?: { readonly owner: string; readonly path?: string; readonly write: WriteLine; readonly end?: () => void }) {
    this.owner = kept?.owner ?? null;
    this.path = kept?.path ?? null;
    this.#write = kept?.write;
    this.#end = kept?.end;
  }

  /** Has to come before the call. It throws when the intent cannot be kept, and then nothing may be asked for. */
  begin(asked: Asked): Begun {
    if (this.#entries.ended) throw new Error("this run has ended, and makes nothing more");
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

  /** Why what is in the file is not all that happened, or null. `recover` goes by the file, so there more is open than here. */
  problem(): string | null {
    return this.#broken ?? null;
  }

  /**
   * Closes the file. The journal itself is closed only when nothing is left open. Otherwise it says that the run is over, and
   * `recover` still has to see to the rest.
   */
  end(): Entry[] {
    if (this.#over) return this.open();
    const left = this.open();
    if (!this.#entries.ended) this.#note(left.length === 0 ? { at: now(), closed: true } : { at: now(), ended: true });
    // An answer that comes later still counts in memory. The number of the file may be another file's by then.
    this.#over = true;
    this.#end?.();
    return left;
  }

  /** A line that cannot be written stops whatever would be made next, and never what is being removed. */
  #note(line: JournalLine, first = false): boolean {
    if (this.#broken === undefined && !this.#over) {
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

/** The text of a line after another one, whose digest stands in it. This finds a line that was lost. It keeps nobody from writing all of it anew. */
export const chained = (line: string, last: string): string => `{"prev":"${last}",${line.slice(1)}`;

/** A second place for journals, which `copiesIn` has looked at. */
export interface Copies {
  readonly directory: string;
  readonly sync: (file: number) => void;
}

/**
 * A journal in a new file that only its owner can read. It is there for good, name and all, before anything is asked for.
 *
 * With `copies` every line goes into a second file as well, and one that has to come before a call is on both disks, and was read
 * from both again, before that call is made. If the second cannot be had, the first says that the call was never made, and nothing
 * is made any more. What is read again comes from the system, which may have it from its memory: `sync` is what it is told by.
 */
export function fileJournal(path: string, header: Omit<JournalHeader, "journal" | "owner" | "startedAt" | "copied">, copies: Copies | null = null): Journal {
  const owner = randomUUID();
  const places = [{ path, sync: fsyncSync as Copies["sync"] }, ...(copies === null ? [] : [{ path: join(copies.directory, basename(path)), sync: copies.sync }])];
  const files: { readonly path: string; readonly file: number; readonly sync: Copies["sync"] }[] = [];
  let last: string | null = null;
  const add = ({ file, sync }: (typeof files)[number], text: string, durable: boolean) => {
    writeAll(file, `${text}\n`);
    if (!durable) return;
    sync(file);
    const bytes = Buffer.from(`${text}\n`);
    const again = Buffer.alloc(bytes.length);
    const from = fstatSync(file).size - bytes.length;
    if (from < 0 || readSync(file, again, 0, again.length, from) !== bytes.length || !again.equals(bytes)) throw new Error("what was written to a journal is not what is in it");
  };
  const write: WriteLine = (line, durable) => {
    const text = last === null ? line.trimEnd() : chained(line.trimEnd(), last);
    const [first, second] = files;
    add(first!, text, durable);
    last = sha256(text);
    if (second === undefined) return;
    try {
      add(second, text, durable);
    } catch (error) {
      const { n, ask } = JSON.parse(line) as { n?: number; ask?: unknown };
      if (ask !== undefined) {
        // It is in the first and will not be asked for. Without this, whoever reads the first would wait for it for good.
        try {
          add(first!, chained(JSON.stringify({ at: now(), n, refused: true }), last), true);
        } catch {}
      }
      throw new Error(`the second copy of the journal could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const end = () => files.forEach(({ file }) => closeSync(file));
  try {
    for (const place of places) files.push({ ...place, file: openSync(place.path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | constants.O_NOFOLLOW, 0o600) });
    write(`${JSON.stringify({ journal: "forklab.journal/2", ...header, owner, startedAt: now(), ...(copies === null ? {} : { copied: true as const }) } satisfies JournalHeader)}\n`, true);
    for (const place of places) {
      const directory = openSync(dirname(place.path), constants.O_RDONLY);
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    }
  } catch (error) {
    end();
    // Made a moment ago, by this very call, for a run that asks for nothing. One without the other would look like a loss.
    if (copies !== null) for (const each of files) unlinkSync(each.path);
    throw error;
  }
  return new Journal({ owner, path, write, end });
}
