import { closeSync, constants, fstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

type Row = Readonly<Record<string, unknown>>;

/**
 * One file that several processes of this computer change one after the other, each change whole or not at all, and on the disk when
 * it returns. It is the SQLite that comes with Node, which calls its own interface to it experimental. On a network's file system
 * nobody can say that the locks hold, so a file there keeps nobody apart.
 */
export class Database {
  readonly #db: DatabaseSync;
  #inside = false;

  /** `schema` is applied once, to a new file. One that another version has made is refused, and never changed. */
  constructor(path: string, { schema, version }: { readonly schema: string; readonly version: number }) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Made here first, so that it never is for others to read, and is no link to something else.
    const file = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      const found = fstatSync(file);
      if (!found.isFile() || (found.mode & 0o077) !== 0) throw new Error(`${path} is not for you alone, so what is in it is not trusted`);
    } finally {
      closeSync(file);
    }
    this.#db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 10_000 });
    try {
      this.#db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = EXTRA; PRAGMA trusted_schema = OFF; PRAGMA secure_delete = ON");
      if (this.one("PRAGMA quick_check")!["quick_check"] !== "ok") throw new Error(`${path} is damaged, so nothing in it is gone by`);
      this.change(() => {
        const is = this.one("PRAGMA user_version")!["user_version"];
        if (is === version) return;
        if (is !== 0 || this.one("SELECT count(*) AS tables FROM sqlite_schema")!["tables"] !== 0) throw new Error(`${path} was made by another version of this program`);
        this.#db.exec(`${schema}; PRAGMA user_version = ${version}`);
      });
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  /** Nobody else changes anything between the first look in `work` and its last change, and if it throws nothing was changed. */
  change<Result>(work: () => Result): Result {
    if (this.#inside) return work();
    this.#db.exec("BEGIN IMMEDIATE");
    this.#inside = true;
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    } finally {
      this.#inside = false;
    }
  }

  one(sql: string, ...values: SQLInputValue[]): Row | undefined {
    return this.#db.prepare(sql).get(...values) as Row | undefined;
  }

  all(sql: string, ...values: SQLInputValue[]): Row[] {
    return this.#db.prepare(sql).all(...values) as Row[];
  }

  /** How many rows were changed. */
  run(sql: string, ...values: SQLInputValue[]): number {
    return Number(this.#db.prepare(sql).run(...values).changes);
  }

  close(): void {
    this.#db.close();
  }
}

/** To be a part of the schema of whoever has leases. */
export const LEASES = "CREATE TABLE leases (name TEXT PRIMARY KEY, holder TEXT NOT NULL, fence INTEGER NOT NULL, until INTEGER NOT NULL) STRICT";

/** The right to do something for a while. Its number is higher than that of everybody who had it before. */
export interface Lease {
  readonly name: string;
  readonly holder: string;
  readonly fence: number;
}

export class LeaseLost extends Error {}

/**
 * One holder at a time, as long as each says from time to time that it is still there. A holder that slept through its end does not
 * know that, so whatever it changes is changed together with a look at its number, in one step: `held` inside of `change`.
 */
export class Leases {
  readonly #db: Database;
  readonly #now: () => number;

  constructor(db: Database, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** Null while somebody else has it. */
  take(name: string, holder: string, ms: number): Lease | null {
    return this.#db.change(() => {
      const now = this.#now();
      const row = this.#db.one("SELECT holder, fence, until FROM leases WHERE name = ?", name);
      if (row !== undefined && (row["until"] as number) > now) return null;
      const fence = ((row?.["fence"] as number | undefined) ?? 0) + 1;
      this.#db.run("INSERT INTO leases VALUES (?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, fence = excluded.fence, until = excluded.until", name, holder, fence, now + ms);
      return { name, holder, fence };
    });
  }

  /** Throws unless it is still held. To be asked in the same step as the change that it is asked for. */
  held({ name, holder, fence }: Lease): void {
    const row = this.#db.one("SELECT until FROM leases WHERE name = ? AND holder = ? AND fence = ?", name, holder, fence);
    if (row === undefined || (row["until"] as number) <= this.#now()) throw new LeaseLost(`${name} is not held any more, so nothing is changed in its name`);
  }

  renew(lease: Lease, ms: number): void {
    this.#db.change(() => {
      this.held(lease);
      this.#db.run("UPDATE leases SET until = ? WHERE name = ?", this.#now() + ms, lease.name);
    });
  }

  /** The number stays, so that the next one is higher. */
  release({ name, holder, fence }: Lease): void {
    this.#db.run("UPDATE leases SET until = 0 WHERE name = ? AND holder = ? AND fence = ?", name, holder, fence);
  }
}
