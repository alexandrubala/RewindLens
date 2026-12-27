# Adapters

An adapter is how RewindLens runs one kind of application inside a machine and speaks to it there. The labs, the diagnosis
and the search know an application through this and nothing else, so another kind of application is another adapter.

There are two: `tasks`, for the three incidents made of suspended functions, and `http-postgres`, for an **HTTP application
with a real PostgreSQL server beside it**. If your application is of that second kind you write no adapter. You write a
configuration: go to [HTTP on PostgreSQL](#http-on-postgresql).

What this is not: RewindLens cannot be pointed at any program from outside. It replays an application that lets itself be
stopped at chosen places. See [What has to be said about it](#what-has-to-be-said-about-it).

## The interface

[`src/causal/adapter.ts`](../src/causal/adapter.ts):

| Member | What it is |
| - | - |
| `id`, `sha256` | A name, and a digest of all that runs in the machine besides the application's own code. Both are in every report |
| `needs` | What the image has to hold besides Node 22. MOCK has only Node, and refuses an adapter that needs more |
| `serve(port, app, locked)` | The machine's own command, starting with `node`. It hosts the application and takes jobs, at that port of 127.0.0.1 or in a place of its own. Once it takes them it prints `{"listening":<port>}` |
| `ask` | The command that hands over one job, run inside the machine as root. It gets `question(port, job, secret)` on standard input |
| `problemWith(event)` | Optional. Why this event could never be sent. Asked before any machine is made |

An incident names its adapter in `adapter`. Without one it is `tasks`.

`synthetic: true` declares that its application, its data and its recording are made up. Leave it out for anything else: then
every report and page says *not declared synthetic*, and nothing of it is published without somebody's review.

**On MOCK, 127.0.0.1 is that of your own computer,** where every program and every web page can knock, and a job can bring code.
So `serve` is told `locked` there. The program then takes a secret from `await globalThis.rewindSecret` before it loads the
application, deletes it there, and does no job without it. `question` gets the same secret. It comes through standard input, is
drawn for each process, and stands in no command, environment, event or report. `fixtures/rewind/service.mjs` does that, and
takes nothing but `POST` with `application/json`, without an `Origin` and up to 4 MiB. An adapter that listens in a place that
nobody else can enter, as `http-postgres` does, needs none of it.

### What goes in and what comes out

A job is `{ nonce, seed, events, patch, onInapplicable }`. `patch` is new code for the application or null, and is applied
before the events. `onInapplicable` says what to do about an event that cannot happen: `stop` there, or `skip` it.

`ask` prints one line, `REWIND-REPLAY <nonce> <answer>`, and ends with 0. The answer is:

```json
{
  "nonce": "…", "instance": "a UUID drawn when the process started", "pid": 7,
  "before": { "state": {}, "waiting": [{ "key": "…", "task": "…" }], "continuity": {} },
  "steps": [{ "id": "p01", "action": "…", "applied": true, "why": null, "resumed": [], "notes": [] }],
  "crash": null,
  "after": { "state": {}, "waiting": [], "continuity": {} }
}
```

Anything that goes wrong ends with another code and the reason on standard error. It becomes an inconclusive replay with that
reason, and never a finding.

### Rules

1. **Looking changes nothing.** A job without events and without a patch gives `after` equal to `before`.
2. **The same events give the same state** in two machines, `state`, `waiting` and `steps` alike. So no times, no random ids
   and no process ids in them.
3. **An event that cannot happen says why, and changes nothing.** It is `applied: false`.
4. **After every event the application rests.** Whatever could still go on by itself has done so before the next event, and
   before `after` is read. If it does not come to rest, that is an error.
5. **A patch changes the code and nothing else.** Work under way goes on, in the new code from its next step.
6. **The machine judges nothing.** It is told no expectations. Invariants and expected books are looked at outside.
7. **`continuity` names what only the captured moment has:** process ids with their start times, connections, open
   transactions. It is a flat map of texts, numbers and nulls. In a fork of memory all of it has to be the source's, or the
   replay is inconclusive. In a machine that was only led to the same state it has to differ.

[`test/support/adapter-contract.ts`](../test/support/adapter-contract.ts) tests these rules, and then has the unchanged
diagnosis find a known witness and judge known repairs. Give it your incident:

```ts
keepsTheContract({ name, incident, trace, witness: ["r2", "r5", "r7"], impossible, verdicts: ["fixes", "does-not-fix"], lab: () => new MockLab(adapter) });
```

It runs on five applications today. `test/support/tally` shares nothing with the others: another protocol, no HTTP, no
tasks. `test/support/vouchers` is a second application on `http-postgres`. Neither took a change to `src/`.

## HTTP on PostgreSQL

One machine holds a real PostgreSQL 17 server, the application, and an agent that starts both and takes the jobs. The agent
sends the recorded HTTP requests, holds those that have no answer yet, and reads the database with `psql` as a role of its
own that can write nothing.

A directory holds the application's files and an `adapter.json`.
[`fixtures/incidents/orders`](../fixtures/incidents/orders) is the demo, and [`fixtures/incidents/holds`](../fixtures/incidents/holds) a second shop, with
two gates in every checkout and no transaction open at either. A smaller one, with no helper of ours in it, is
[`test/support/vouchers`](../test/support/vouchers).

### 1. Say what there is

```json
{
  "schema": "rewind.http-postgres/1",
  "id": "vouchers",
  "app": { "command": ["node", "service.cjs"], "files": ["service.cjs"], "repairable": "rules.cjs", "port": 9000, "health": "/up", "reload": "/reload" },
  "database": { "name": "marketing", "role": "tills", "setup": ["tables.sql", "campaigns.sql"], "sessions": ["till-a", "till-b", "till-c"] },
  "actions": {
    "voucher.redeemed": { "task": "voucher {voucher}", "request": ["POST", "/redemptions"], "body": { "voucher": "{voucher}", "campaign": "{campaign}", "amount": "{amount}" } },
    "voucher.goes-on": { "release": "budget-read:{voucher}" }
  },
  "observe": { "redemptions": "SELECT voucher, campaign, amount FROM redemptions" },
  "invariants": { "within-budget": "SELECT c.id AS subject, sum(r.amount)::int AS found FROM … HAVING sum(r.amount) > c.budget" },
  "limits": { "bootMs": 40000, "settleMs": 10000 }
}
```

| Key | Meaning |
| - | - |
| `app.command` | Run without a shell, in a directory with the files named here and `rewind-gate.mjs` |
| `app.repairable` | The one file that repairs may change. Its text is the incident's `app` |
| `app.health` | Answers 200 once the application is ready |
| `app.reload` | Answers 200 to a POST once `repairable` was read again |
| `database.setup` | SQL files, each run as `role` in one transaction |
| `database.sessions` | The `application_name` of every connection the application opens at its start and keeps. All of them, and no others |
| `actions` | An event either sends one request or lets go on what waits at a gate. `{name}` stands for the event's argument |
| `observe` | Queries whose rows are the state. No times and no random ids in them |
| `invariants` | Queries that give a row with a text `subject` and a whole number `found` for each thing that is broken, and none when all is well |

A key that means nothing here is refused, and so is anything else that is wrong, with the place named.

The application gets `PORT`, `PGHOST` (a socket directory), `PGUSER`, `PGDATABASE`, `REWIND_GATE`, `HOME` and `TMPDIR` in its
environment. It needs no password: PostgreSQL knows it by the user it runs as. It can read its files and change none of them, and
writes to `HOME` or `TMPDIR` if it has to. The packages in the image are `pg` 8.23.1 and what that needs. The files, the SQL and
the configuration may take 120 KiB together. All of them have to be in the directory itself: a link in there is refused.

**Put no secret and no real person's data in any of them.** They are part of the machine's command, and reports quote them. A file
with a name such as `.env` or `.aws/credentials` is refused before it is read. **An application of your own
runs with `--provider container`. A cluster refuses it,** and no option changes that: it is given
[only what was read here](../SECURITY.md#what-to-put-on-a-cluster), since no search finds every secret, and no snapshot forgets one.

### 2. Put in the gates

A gate is a place where a request stops until an event lets it go on. That is what makes a race repeatable, and what there is
to capture. The request sends one HTTP POST to `REWIND_GATE`, with its own `rewind-operation` header and what it has read so
far, and waits for the answer:

```text
POST / HTTP/1.1
rewind-operation: 3

{ "gate": "budget-read:V-1", "seen": { "left": 100 } }
```

In Node, `rewind-gate.mjs` does that: `await gate("budget-read:V-1", request.headers["rewind-operation"], { left: 100 })`.
Without `REWIND_GATE` in the environment it does nothing at all, so the same code runs in production.

Two things to get right:

- **No time limit on that call.** Node's `fetch` gives up after five minutes. `http.request` does not.
- **Put a gate where other work can come between,** as between a read and the write that relies on it. A race between two
  statements with no gate between them is not played, and a repair that only makes the window smaller can look like a fix.

### 3. Write the incident

A module like [`src/incidents/orders.ts`](../src/incidents/orders.ts): the warm-up that ends with a request at a gate, checks
that this is so by PostgreSQL's own word, the repairs, and what the books have to say afterwards, worked out by hand. Take
`adapter` and `app` from `httpPostgres(directory)`, and read observations with `stateOf`.

### When the application rests

After each event the agent waits until every request under way

- was answered, or
- waits at a gate, or
- waits in PostgreSQL for a lock that a transaction waiting at a gate holds, directly or through others. This is asked of
  `pg_blocking_pids`.

Two sessions that wait for each other are a deadlock. PostgreSQL ends it after a second, and the agent waits for that. Anything
else that takes longer than `settleMs` is an error.

PostgreSQL knows nothing of requests, and as many waiting sessions as requests prove nothing: one request can wait in two
sessions while another is still at work. So the agent keeps track of which request waits in which session. A session that did
nothing since the last event still has the request it had. When one request alone went on, what is new in the database is
its. When several went on, each has to wait in the session it had before. Where that does not tell, the job ends in an error
that says so, and no state is reported.

**So a request may use one session at a time, and keep it for as long as others can go on together with it.** One that asks in
two sessions at once is refused when it waits. A request that waits for a lock and does work of its own meanwhile cannot be
seen from outside. Do not write one.

### What goes wrong, and what is said then

| What happens | What the report says |
| - | - |
| SQL in the setup fails | `campaigns.sql failed: psql ended with code 3: ERROR: …` |
| The application ends at its start | `the application ended with code 7: no licence` |
| It opens other sessions than it said | `its database sessions are till-a, till-b, and not till-a, till-b, till-c` |
| A request hangs | `the application did not come to rest within 8000 ms: voucher V-1 got no answer, and waits neither at a gate nor for a lock that will be held` |
| A request waits in two sessions at once | `… did not come to rest within 8000 ms: 2 sessions wait for locks (till-b, till-c) and 1 request does (voucher V-1). A request can use only one session at a time here` |
| Several requests went on, and one is not in its session | `… 2 requests (…) and as many sessions (…) wait, and which one waits where cannot be told, since several went on at the same time` |
| The application dies of an event | `the application threw: the application ended with code 9: cannot go on` |
| A connection is lost | `the application ended with code 1: error: terminating connection due to administrator command` |
| An invariant gives no number | `the invariant within-budget has to give a text "subject" and a whole number "found", and gave …` |
| A fork is not the captured database going on | `the branch does not carry on what was captured: another postgres.started, …` |

Each of these makes the replay inconclusive. A machine in which a job failed takes no other.

### What is locked down

PostgreSQL, the application and the agent are three users of the machine. The machine's command starts as root, to give each
its own, and is root no more once the application is started.

- **PostgreSQL** listens on a Unix socket and on no address. It asks the kernel who is at the other end, and lets each user in as
  one role only: the application as its own, into its own database, and the agent as the one that looks.
- **The application's role** is no superuser and owns only its own database. **The role that looks** is a member of `pg_monitor` and
  `pg_read_all_data`, sees rows whatever policy is on them, and can write nothing.
- **Jobs** come in through a Unix socket in a directory that only the agent can enter. There the agent also says which variables it was
  started with that nobody gave it, by name alone, since [nobody else may be able to see them](../SECURITY.md#what-is-not-protected). The application and the gates listen on
  127.0.0.1, and a gate takes nothing but a name and what was read.

In local containers there is besides no network but loopback, no published port, a read-only file system, three capabilities that
only the start uses, and a limit of 768 MiB, 2 processors and 128 processes. On Virtax every machine is made on a network of its own, with egress off.

[SECURITY.md](../SECURITY.md) says what that keeps out, how it is tested, and what it does not keep out.

## What has to be said about it

- **The scheduling is cooperative and part of the application.** The gates are in the demo's source, put there on purpose, and
  so is the bug. PostgreSQL, its transactions, locks and isolation levels are real, and so are the HTTP requests.
- **Containers show no captured memory.** A fork is a new container that was led to the same state. Reports say so, and count
  no fork as carrying on.
- **PostgreSQL runs with autovacuum and JIT off,** so that nothing happens in it that no event asked for, and its cluster is
  made without a sync. Commits are durable as always.
- **Sessions are few and fixed.** An application with a pool that grows, shrinks or reconnects does not fit yet.
- **The seed changes nothing here.** One event at a time is played out, and a gate lets go on whoever came first.
- **An application owns its own data.** It cannot reach the agent, the server's files or the role that judges. But what it writes
  into its own tables is what the invariants see. See [what is not protected](../SECURITY.md#what-is-not-protected).
