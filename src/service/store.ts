import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { Database, LEASES, Leases, type Lease } from "../core/database.ts";
import { UsageError } from "../core/usage-error.ts";
import type { CleanupReceipt } from "../providers/provider.ts";
import { ALL_TENANTS, assertLimits, beyond, HELD, type Amounts, type Limits } from "./limits.ts";

const SCHEMA = `
CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), limits TEXT NOT NULL) STRICT;
CREATE TABLE tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, limits TEXT NOT NULL, disabled INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE tokens (id TEXT PRIMARY KEY, tenant TEXT NOT NULL REFERENCES tenants (id), digest TEXT NOT NULL, expires INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE jobs (
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL REFERENCES tenants (id), fixture TEXT NOT NULL, sha256 TEXT NOT NULL,
  parallel INTEGER NOT NULL, forks INTEGER NOT NULL, ms INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'unclean', 'ended')), outcome TEXT, problem TEXT, result TEXT,
  submitted INTEGER NOT NULL, giveUp INTEGER NOT NULL, started INTEGER, deadline INTEGER, ended INTEGER,
  cancel INTEGER NOT NULL DEFAULT 0, again INTEGER NOT NULL DEFAULT 0, worker TEXT,
  ${HELD.map((what) => `${what} INTEGER NOT NULL`).join(", ")}, credits INTEGER NOT NULL, charged INTEGER
) STRICT;
CREATE INDEX jobsByState ON jobs (state, tenant);
CREATE TABLE things (
  job TEXT NOT NULL REFERENCES jobs (id), kind TEXT NOT NULL CHECK (kind IN ('machine', 'snapshot')), name TEXT NOT NULL, id TEXT,
  state TEXT NOT NULL CHECK (state IN ('asked', 'there', 'gone')), ${HELD.map((what) => `${what} INTEGER NOT NULL`).join(", ")}, PRIMARY KEY (job, kind, name)
) STRICT;
CREATE TABLE ledger (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, tenant TEXT NOT NULL REFERENCES tenants (id), job TEXT REFERENCES jobs (id), what TEXT NOT NULL, credits INTEGER NOT NULL) STRICT;
CREATE TRIGGER ledgerIsNotChanged BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT, 'the ledger is only added to'); END;
CREATE TRIGGER ledgerIsNotCut BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT, 'the ledger is only added to'); END;
CREATE TRIGGER jobsStayWithTheirTenant BEFORE UPDATE OF tenant ON jobs BEGIN SELECT RAISE(ABORT, 'a job stays with its tenant'); END;
${LEASES}`;

/** One for everybody who does not get in, whatever the reason. Which one it is, only the operator can see. */
export class NotAuthorized extends UsageError {
  constructor() {
    super("this token is not valid");
  }
}
/** The same words for a job that is somebody else's and for one that never was. */
export class NoSuchJob extends UsageError {
  constructor() {
    super("there is no such job");
  }
}
/** The job may not go on: it was cancelled, its time is up, or somebody else has it now. */
export class Stopped extends Error {}

export interface Tenant {
  readonly id: string;
  readonly limits: Limits;
}
export interface Job {
  readonly id: string;
  readonly tenant: string;
  readonly fixture: string;
  readonly sha256: string;
  readonly parallel: number;
  readonly forks: number;
  readonly ms: number;
  readonly state: "queued" | "running" | "unclean" | "ended";
  readonly outcome: string | null;
  readonly problem: string | null;
  readonly submitted: number;
  readonly started: number | null;
  readonly deadline: number | null;
  readonly ended: number | null;
  readonly worker: string | null;
  /** Reserved for it, and then what it was charged. Thousandths of a second of one processor. */
  readonly credits: number;
  readonly charged: number | null;
  readonly amounts: Amounts;
}
export interface Thing {
  readonly kind: "machine" | "snapshot";
  readonly name: string;
  readonly id: string | null;
  readonly state: "asked" | "there" | "gone";
}
export interface Asked extends Pick<Job, "fixture" | "sha256" | "parallel" | "forks" | "ms" | "credits" | "amounts"> {}
export interface Usage {
  readonly held: Amounts;
  readonly jobs: number;
  readonly queued: number;
  /** What is left of what was granted, without what is reserved for jobs that are waiting or under way. */
  readonly credits: number;
}

type Row = Readonly<Record<string, unknown>>;
const amountsIn = (row: Row): Amounts => Object.fromEntries(HELD.map((what) => [what, row[what] as number])) as Amounts;
const jobIn = (row: Row): Job => {
  const rest = Object.fromEntries(Object.entries(row).filter(([name]) => FIELDS.includes(name)));
  return { ...(rest as unknown as Job), amounts: amountsIn(row) };
};
const SUMS = HELD.map((what) => `coalesce(sum(${what}), 0) AS ${what}`).join(", ");
const FIELDS = ["id", "tenant", "fixture", "sha256", "parallel", "forks", "ms", "state", "outcome", "problem", "submitted", "started", "deadline", "ended", "worker", "credits", "charged"];
const JOB = [...FIELDS, ...HELD].join(", ");
/** Their capacity is reserved. Those that wait have only their credits set aside. */
const HOLDING = "state IN ('running', 'unclean')";

const TOKEN = /^rwl_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;
/** Of 32 random bytes, so nobody finds them again from this, and a slow hash would add nothing. */
const digestOfToken = (secret: string) => createHash("sha256").update(secret).digest();
const NOBODYS = digestOfToken("");
const leaseOf = (job: string) => `job ${job}`;

/**
 * Who the tenants are, what each may have and has, and which things are whose. It is the only place where that stands, and every
 * change of it looks and writes in one step. So two processes cannot both take the last of something, and a worker that was
 * asleep while another one took its job over changes nothing.
 */
export class Store {
  readonly #db: Database;
  readonly #leases: Leases;
  readonly #now: () => number;

  constructor(path: string, now: () => number = Date.now) {
    this.#db = new Database(path, { schema: SCHEMA, version: 1 });
    this.#now = now;
    this.#leases = new Leases(this.#db, now);
    this.#db.change(() => this.#db.run("INSERT INTO settings VALUES (1, ?) ON CONFLICT DO NOTHING", JSON.stringify(ALL_TENANTS)));
  }

  close(): void {
    this.#db.close();
  }

  // For the operator, who is whoever may read the file. No tenant gets to these.

  limitAll(limits: Limits): void {
    this.#db.run("UPDATE settings SET limits = ?", JSON.stringify(assertLimits(limits)));
  }

  addTenant(name: string, limits: Limits, credits: number): string {
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) throw new UsageError("a tenant's name has small letters, digits and -, and at most 41 of them");
    return this.#db.change(() => {
      if (this.#db.one("SELECT 1 FROM tenants WHERE name = ?", name) !== undefined) throw new UsageError(`there is a tenant ${name} already`);
      const id = `tnt_${randomUUID()}`;
      this.#db.run("INSERT INTO tenants (id, name, limits) VALUES (?, ?, ?)", id, name, JSON.stringify(assertLimits(limits)));
      this.#grant(id, credits);
      return id;
    });
  }

  grant(name: string, credits: number): void {
    this.#db.change(() => this.#grant(this.#named(name), credits));
  }

  /** Its jobs are ended by their workers at their next word, none is begun, and no token of it is good. */
  disable(name: string, disabled = true): void {
    this.#db.change(() => this.#db.run("UPDATE tenants SET disabled = ? WHERE id = ?", disabled ? 1 : 0, this.#named(name)));
  }

  /** The one time that the token is seen. What is kept does not give it back. */
  issue(name: string, forMs: number): { readonly token: string; readonly id: string; readonly expires: number } {
    if (!(forMs > 0) || forMs > 30 * 86_400_000) throw new UsageError("a token is good for 30 days at most");
    const [id, secret] = [randomBytes(8).toString("hex"), randomBytes(32).toString("base64url")];
    const expires = this.#now() + forMs;
    this.#db.change(() => this.#db.run("INSERT INTO tokens (id, tenant, digest, expires) VALUES (?, ?, ?, ?)", id, this.#named(name), digestOfToken(secret).toString("hex"), expires));
    return { token: `rwl_${id}_${secret}`, id, expires };
  }

  revoke(id: string): boolean {
    return this.#db.run("UPDATE tokens SET revoked = 1 WHERE id = ?", id) === 1;
  }

  /** Of everybody, for the operator alone. */
  overview() {
    return this.#db.change(() => ({
      limits: this.#all(),
      ...this.#usage(null),
      tenants: this.#db.all("SELECT id, name, disabled FROM tenants ORDER BY name").map((row) => ({ name: row["name"] as string, disabled: row["disabled"] === 1, ...this.#usage(row["id"] as string) })),
      unclean: this.#db.all(`SELECT ${JOB} FROM jobs WHERE state = 'unclean' ORDER BY rowid`).map(jobIn),
    }));
  }

  /** What an operator knows of a job that could not be shown to be gone. It is charged in full. */
  resolve(job: string, how: string): void {
    this.#db.change(() => {
      const row = this.#db.one(`SELECT ${JOB} FROM jobs WHERE id = ? AND state = 'unclean'`, job);
      if (row === undefined) throw new UsageError("there is no such job that waits for this");
      if (how.trim() === "") throw new UsageError("say how you know that nothing of it is left");
      this.#db.run("UPDATE things SET state = 'gone' WHERE job = ?", job);
      this.#end(jobIn(row), { outcome: (row["outcome"] as string | null) ?? "lost", problem: `an operator said that nothing of it is left: ${how.slice(0, 500)}`, result: null, charged: row["credits"] as number });
    });
  }

  // For tenants. Each begins with the token, and nothing else says who is asking.

  tenantOf(token: string): Tenant {
    const [, id = "", secret = ""] = TOKEN.exec(token) ?? [];
    const row = this.#db.one("SELECT k.digest, k.expires, k.revoked, t.id, t.limits, t.disabled FROM tokens k JOIN tenants t ON t.id = k.tenant WHERE k.id = ?", id);
    // Compared in any case, so that how long it takes does not say whether there is such a token.
    const same = timingSafeEqual(digestOfToken(secret), row === undefined ? NOBODYS : Buffer.from(row["digest"] as string, "hex"));
    if (row === undefined || secret === "" || !same || row["revoked"] !== 0 || row["disabled"] !== 0 || (row["expires"] as number) <= this.#now()) throw new NotAuthorized();
    return { id: row["id"] as string, limits: JSON.parse(row["limits"] as string) as Limits };
  }

  /** Sets the credits aside at once, so that what waits is paid for. Room is taken only when its turn comes. */
  submit(token: string, ask: (tenant: Tenant) => Asked): Job {
    return this.#db.change(() => {
      const tenant = this.tenantOf(token);
      const asked = ask(tenant);
      const [all, now] = [this.#all(), this.#now()];
      this.#giveUp();
      for (const [limits, whose] of [[tenant.limits, "one tenant"], [all, "all tenants"]] as const) {
        const never = beyond(limits, none, asked.amounts) ?? (asked.forks > limits.forks ? "forks" : asked.ms > limits.jobMs ? "jobMs" : limits.jobs < 1 ? "jobs" : null);
        if (never !== null) throw new UsageError(`this job takes more than ${whose} may have at once: ${never}. Nothing was accepted`);
        if (this.#usage(whose === "one tenant" ? tenant.id : null).queued >= limits.queued) throw new UsageError(`as many jobs are waiting as may wait for ${whose}. Nothing was accepted`);
      }
      if (this.#usage(tenant.id).credits < asked.credits) throw new UsageError("there are not enough credits left for as long as this job may take. Nothing was accepted");
      const id = `job_${randomUUID()}`;
      this.#db.run(
        `INSERT INTO jobs (id, tenant, fixture, sha256, parallel, forks, ms, state, submitted, giveUp, ${HELD.join(", ")}, credits) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ${HELD.map(() => "?").join(", ")}, ?)`,
        id, tenant.id, asked.fixture, asked.sha256, asked.parallel, asked.forks, asked.ms, now, now + Math.min(tenant.limits.queuedMs, all.queuedMs), ...HELD.map((what) => asked.amounts[what]), asked.credits,
      );
      return this.#ofTenant(tenant, id);
    });
  }

  jobsOf(token: string): Job[] {
    return this.#db.all(`SELECT ${JOB} FROM jobs WHERE tenant = ? ORDER BY rowid`, this.tenantOf(token).id).map(jobIn);
  }

  jobOf(token: string, job: string): Job {
    return this.#ofTenant(this.tenantOf(token), job);
  }

  resultOf(token: string, job: string): string | null {
    const { id } = this.jobOf(token, job);
    return this.#db.one("SELECT result FROM jobs WHERE id = ?", id)!["result"] as string | null;
  }

  thingsOf(token: string, job: string): Thing[] {
    return this.#thingsOf(this.jobOf(token, job).id);
  }

  usageOf(token: string): Usage & { readonly limits: Limits } {
    const tenant = this.tenantOf(token);
    return { ...this.#db.change(() => this.#usage(tenant.id)), limits: tenant.limits };
  }

  /** One that waits is over at once. One that is under way is ended by its worker, which then removes its things. */
  cancel(token: string, job: string): Job {
    return this.#db.change(() => {
      const tenant = this.tenantOf(token);
      const found = this.#ofTenant(tenant, job);
      if (found.state === "queued") this.#end(found, { outcome: "cancelled", problem: null, result: null, charged: 0 });
      else this.#db.run("UPDATE jobs SET cancel = 1 WHERE id = ? AND state = 'running'", found.id);
      return this.#ofTenant(tenant, job);
    });
  }

  /** Has a worker look once more for what could not be shown to be gone. The tenant removes nothing itself. */
  askAgain(token: string, job: string): Job {
    return this.#db.change(() => {
      const tenant = this.tenantOf(token);
      const found = this.#ofTenant(tenant, job);
      if (found.state !== "unclean") throw new UsageError("nothing of this job waits to be removed");
      this.#db.run("UPDATE jobs SET again = 1 WHERE id = ?", found.id);
      return found;
    });
  }

  // For workers. Each names the lease of its job, and it is looked at in the same step.

  /**
   * The next job for which there is room, for its tenant and in all, and takes that room. Whoever has the least under way is first, then
   * whoever came first, and one that has to wait for room holds up nobody else.
   */
  claim(worker: string, leaseMs: number): { readonly job: Job; readonly lease: Lease } | null {
    return this.#db.change(() => {
      this.#giveUp();
      const [all, now] = [this.#all(), this.#now()];
      const waiting = this.#db.all(
        `SELECT j.*, t.limits FROM jobs j JOIN tenants t ON t.id = j.tenant WHERE j.state = 'queued' AND t.disabled = 0 ORDER BY (SELECT count(*) FROM jobs o WHERE o.tenant = j.tenant AND o.${HOLDING}), j.rowid`,
      );
      for (const row of waiting) {
        const job = jobIn(row);
        const fits = (limits: Limits, { held, jobs }: Usage) => jobs < limits.jobs && beyond(limits, held, job.amounts) === null;
        if (!fits(all, this.#usage(null)) || !fits(JSON.parse(row["limits"] as string) as Limits, this.#usage(job.tenant))) continue;
        const lease = this.#leases.take(leaseOf(job.id), worker, leaseMs);
        if (lease === null) continue;
        this.#db.run("UPDATE jobs SET state = 'running', started = ?, deadline = ?, worker = ? WHERE id = ?", now, now + job.ms, worker, job.id);
        return { job: this.#job(job.id), lease };
      }
      return null;
    });
  }

  /** Says that the worker is still there, for as long as the job may take and its removal with it, and hears whether to stop. */
  beat(job: string, lease: Lease, leaseMs: number, removalMs: number): void {
    this.#db.change(() => {
      this.#leases.held(lease);
      const { deadline } = this.#job(job);
      if (this.#now() < deadline! + removalMs) this.#leases.renew(lease, leaseMs);
    });
    this.live(job, lease);
  }

  /** Throws unless this worker still has the job, and the job may still go on. */
  live(job: string, lease: Lease): Job {
    return this.#db.change(() => {
      this.#leases.held(lease);
      const row = this.#db.one(`SELECT j.*, t.disabled FROM jobs j JOIN tenants t ON t.id = j.tenant WHERE j.id = ? AND j.state = 'running'`, job);
      if (lease.name !== leaseOf(job) || row === undefined) throw new Stopped("the job is not under way");
      if (row["cancel"] !== 0) throw new Stopped("the job was cancelled");
      if (row["disabled"] !== 0) throw new Stopped("its tenant was shut out");
      if ((row["deadline"] as number) <= this.#now()) throw new Stopped("the time of the job is up");
      return jobIn(row);
    });
  }

  /** Before anything is asked for: that there is room for it in what is reserved, and that it is asked for. */
  asks(job: string, lease: Lease, kind: Thing["kind"], name: string, more: Amounts): void {
    this.#db.change(() => {
      const { amounts, forks } = this.live(job, lease);
      const over = beyond(amounts, amountsIn(this.#db.one(`SELECT ${SUMS} FROM things WHERE job = ? AND state <> 'gone'`, job)!), more);
      if (over !== null) throw new Error(`${name} was not made: the job would have more than was reserved for it: ${over}`);
      const made = this.#db.one("SELECT count(*) AS made FROM things WHERE job = ? AND kind = 'machine'", job)!["made"] as number;
      if (kind === "machine" && made >= forks) throw new Error(`${name} was not made: the job has made the ${forks} machines that it may`);
      this.#db.run(`INSERT INTO things VALUES (?, ?, ?, NULL, 'asked', ${HELD.map(() => "?").join(", ")})`, job, kind, name, ...HELD.map((what) => more[what]));
    });
  }

  made(job: string, lease: Lease, kind: Thing["kind"], name: string, id: string): void {
    this.#db.change(() => {
      this.#leases.held(lease);
      this.#db.run("UPDATE things SET id = ?, state = 'there' WHERE job = ? AND kind = ? AND name = ? AND state = 'asked'", id, job, kind, name);
    });
  }

  /** That this very thing was made for this job, is still there, and the job may still go on. */
  owned(job: string, lease: Lease, kind: Thing["kind"], { id, name }: { readonly id: string; readonly name: string }): void {
    this.#db.change(() => {
      this.live(job, lease);
      if (this.#db.one("SELECT 1 FROM things WHERE job = ? AND kind = ? AND name = ? AND id = ? AND state = 'there'", job, kind, name, id) === undefined) throw new Error(`this job has no such ${kind}`);
    });
  }

  gone(job: string, lease: Lease, name?: string): void {
    this.#db.change(() => {
      this.#leases.held(lease);
      if (name === undefined) this.#db.run("UPDATE things SET state = 'gone' WHERE job = ?", job);
      else this.#db.run("UPDATE things SET state = 'gone' WHERE job = ? AND kind = 'machine' AND name = ?", job, name);
    });
  }

  /** What was reserved is given back only when nothing of the job is there any more. Until then it is held, whoever has to wait. */
  finish(job: string, lease: Lease, { outcome, problem, result, clean }: { readonly outcome: string; readonly problem: string | null; readonly result: string | null; readonly clean: boolean }): Job {
    return this.#db.change(() => {
      this.#leases.held(lease);
      const found = this.#job(job);
      const left = this.#db.one("SELECT count(*) AS left FROM things WHERE job = ? AND state <> 'gone'", job)!["left"] as number;
      const used = Math.min(found.credits, found.amounts.cpus * Math.max(0, this.#now() - found.started!));
      // Cancellation or tenant disablement may arrive between heartbeats, even after the last replay.
      // Resolve it in the same transaction as finish, rather than publishing a stale successful result.
      const stopped = this.#db.one("SELECT j.cancel, t.disabled FROM jobs j JOIN tenants t ON t.id = j.tenant WHERE j.id = ?", job)!;
      const final = stopped["cancel"] !== 0 ? { outcome: "cancelled", problem: "the job was cancelled", result: null }
        : stopped["disabled"] !== 0 ? { outcome: "inconclusive", problem: "its tenant was shut out", result: null }
        : { outcome, problem, result };
      if (clean && left === 0) this.#end(found, { ...final, charged: used });
      else this.#unclean(found, final.outcome, final.problem ?? "not all of its things were seen removed", final.result);
      this.#leases.release(lease);
      return this.#job(job);
    });
  }

  /** Jobs whose worker has not been heard of, and those whose removal is to be tried again. */
  lost(): Job[] {
    return this.#db.all(
      `SELECT ${JOB} FROM jobs j WHERE (state = 'running' AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.name = 'job ' || j.id AND l.until > ?)) OR (state = 'unclean' AND again = 1) ORDER BY rowid`, this.#now(),
    ).map(jobIn);
  }

  /** Null while somebody has it. From then on, whoever had it before changes nothing. */
  takeOver(job: string, worker: string, leaseMs: number): { readonly lease: Lease; readonly things: Thing[] } | null {
    return this.#db.change(() => {
      const lease = this.#leases.take(leaseOf(job), worker, leaseMs);
      if (lease === null) return null;
      if (this.#db.one(`SELECT 1 FROM jobs WHERE id = ? AND ${HOLDING}`, job) === undefined) return this.#leases.release(lease), null;
      this.#db.run("UPDATE jobs SET again = 0 WHERE id = ?", job);
      return { lease, things: this.#thingsOf(job).filter(({ state }) => state !== "gone") };
    });
  }

  /** How long a lost job went on, nobody knows. So it is charged all that was set aside for it. */
  recovered(job: string, lease: Lease, { left, settled }: CleanupReceipt & { readonly settled: boolean }): Job {
    return this.#db.change(() => {
      this.#leases.held(lease);
      const found = this.#job(job);
      const unheard = this.#db.one("SELECT count(*) AS unheard FROM things WHERE job = ? AND state = 'asked'", job)!["unheard"] as number;
      if (left.length === 0 && (settled || unheard === 0)) {
        this.#db.run("UPDATE things SET state = 'gone' WHERE job = ?", job);
        this.#end(found, { outcome: found.outcome ?? "lost", problem: found.problem ?? "its worker was not heard of any more", result: null, charged: found.credits });
      } else this.#unclean(found, found.outcome ?? "lost", left.length > 0 ? `not all of its things could be removed: ${left[0]!.why}` : "something was asked for without an answer, and may still come", null);
      this.#leases.release(lease);
      return this.#job(job);
    });
  }

  #end(job: Job, { outcome, problem, result, charged }: { readonly outcome: string; readonly problem: string | null; readonly result: string | null; readonly charged: number }): void {
    const now = this.#now();
    this.#db.run("UPDATE jobs SET state = 'ended', outcome = ?, problem = ?, result = coalesce(?, result), ended = ?, charged = ? WHERE id = ?", outcome, problem, result, now, charged, job.id);
    if (charged > 0) this.#db.run("INSERT INTO ledger (at, tenant, job, what, credits) VALUES (?, ?, ?, 'charged', ?)", now, job.tenant, job.id, -charged);
  }

  #unclean({ id }: Job, outcome: string, problem: string, result: string | null): void {
    this.#db.run("UPDATE jobs SET state = 'unclean', outcome = ?, problem = ?, result = coalesce(?, result) WHERE id = ?", outcome, problem, result, id);
  }

  /** Those that have waited for too long. They held no room, and their credits are given back. */
  #giveUp(): void {
    for (const row of this.#db.all(`SELECT ${JOB} FROM jobs WHERE state = 'queued' AND giveUp <= ?`, this.#now())) this.#end(jobIn(row), { outcome: "expired", problem: "its turn did not come in time", result: null, charged: 0 });
  }

  #usage(tenant: string | null): Usage {
    const [where, whose] = tenant === null ? ["", []] : [" AND tenant = ?", [tenant]];
    const holding = this.#db.one(`SELECT count(*) AS jobs, ${SUMS} FROM jobs WHERE ${HOLDING}${where}`, ...whose)!;
    const queued = this.#db.one(`SELECT count(*) AS queued FROM jobs WHERE state = 'queued'${where}`, ...whose)!["queued"] as number;
    const balance = this.#db.one(`SELECT (SELECT coalesce(sum(credits), 0) FROM ledger WHERE 1${where}) - (SELECT coalesce(sum(credits), 0) FROM jobs WHERE state <> 'ended'${where}) AS credits`, ...whose, ...whose)!;
    return { held: amountsIn(holding), jobs: holding["jobs"] as number, queued, credits: balance["credits"] as number };
  }

  #all(): Limits {
    return JSON.parse(this.#db.one("SELECT limits FROM settings")!["limits"] as string) as Limits;
  }

  #named(name: string): string {
    const row = this.#db.one("SELECT id FROM tenants WHERE name = ?", name);
    if (row === undefined) throw new UsageError(`there is no tenant ${name}`);
    return row["id"] as string;
  }

  #grant(tenant: string, credits: number): void {
    if (!Number.isSafeInteger(credits) || credits < 0) throw new UsageError("credits are a whole number of at least 0");
    this.#db.run("INSERT INTO ledger (at, tenant, what, credits) VALUES (?, ?, 'granted', ?)", this.#now(), tenant, credits);
  }

  #job(id: string): Job {
    const row = this.#db.one(`SELECT ${JOB} FROM jobs WHERE id = ?`, id);
    if (row === undefined) throw new NoSuchJob();
    return jobIn(row);
  }

  #ofTenant({ id }: Tenant, job: string): Job {
    const row = this.#db.one(`SELECT ${JOB} FROM jobs WHERE id = ? AND tenant = ?`, job, id);
    if (row === undefined) throw new NoSuchJob();
    return jobIn(row);
  }

  #thingsOf(job: string): Thing[] {
    return this.#db.all("SELECT kind, name, id, state FROM things WHERE job = ? ORDER BY rowid", job) as unknown as Thing[];
  }
}

const none = Object.fromEntries(HELD.map((what) => [what, 0])) as Amounts;
