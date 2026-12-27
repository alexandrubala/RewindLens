# Security

RewindLens runs an application that is known to be broken, over and over, and writes reports about it. This page says what is
kept apart while it does that, what is not, and how to report a hole.

## Report a hole

**Please do not open a public issue with the details.** Use
[Report a vulnerability](https://github.com/alexandrubala/RewindLens/security/advisories/new) on this repository's Security tab.
Only its maintainers can read that. If the page is not there, open an issue that says only that you have found something, and
wait to be asked for the rest.

What helps:

- the commit, the command you ran, and whether it was on MOCK, in local containers or on Virtax,
- what you could reach or change that you should not have, and the shortest way to it,
- the adapter configuration, trace or report that does it, **with made-up data only**.

Please try it on your own computer or your own cluster. No customer data, no keys, and no private report belongs in it. You get
an answer there, the fix is made in private, and it is published together with a description that names you if you wish. This is
a small project: there is no bounty, and no time is promised. Holes in Virtax, PostgreSQL, Node or Alpine belong to those projects.

Fixes go into the newest code alone. That is the newest commit on `main` once the branch with a fix is merged there, and until
then that branch. Older commits, and images made from them, get none. This page describes the code that it comes with.

## What is protected, and from whom

| What | From | By |
| - | - | - |
| The agent, its jobs and its evidence | The application in the same machine | Another user, a Unix socket in a directory that only the agent can enter, no capabilities, `no_new_privs` |
| PostgreSQL's files, its server's role and the role that judges | The application | The kernel's word for who connects (`peer`), one role for each user, no passwords, no TCP |
| What the invariants say | An application that hides rows or shadows tables and functions | A role that no row policy binds, PostgreSQL's own schema first, its functions named in full |
| This computer | A machine or a container | No network but loopback, no published port, no mounted directory, limits on memory, processors and processes. On Virtax a virtual machine without egress |
| This computer's files | An adapter, a trace, a candidate or a report that somebody else wrote | Nothing outside its directory, no links, a size asked before reading, a limit on depth |
| Other containers | A run's cleanup | The run's own label, and removal by id |
| Private words in a report | Publishing them by accident | Named fields only, and [only words that were read](#before-a-report-gets-out) |
| The key of a cluster | Logs, reports and pages | It is taken from the environment only and blacked out in all that is written: as it is, and as it looks in an address, in JSON, in base64 and as hex |

### Three users in a PostgreSQL machine

| User | Number | Runs | Can write |
| - | - | - | - |
| `postgres` | 70 | The server | The database's files |
| `rewind` | 901 | The agent, and `psql` as `rewind_probe`, which reads everything and writes nothing | The application's code, for a repair. The socket for jobs |
| `rewind-app` | 902 | The application, as its own role in its own database | Its home directory, and what is open to everybody, such as `/tmp` |

Giving each its user takes root. So the machine's command starts as root. It makes the directories, starts the three, and gives
root up for good as soon as the application is started, before that is sent a request. From then on nothing in the machine is
root. In a container it has three of root's rights to do this with, `CHOWN`, `SETGID` and `SETUID`, and nobody can gain more. If
the image lacks one of the users, or the command does not start as root, it says so and takes no job.

[`test/support/intruder`](test/support/intruder) is an application that tries to get past this in 32 ways: it logs in as
somebody else, sends jobs, reads the database's files and the agent's memory, changes its own code, takes other roles, asks the
server to run a program, and calls out. [`test/postgres/intruder.test.ts`](test/postgres/intruder.test.ts) holds each try to the
refusal of the kernel or of PostgreSQL, checks that the machine goes on as if nothing had been, and that such an application
still works and can still be repaired. It runs in local containers.

## What is not protected

- **This is no sandbox for code you do not trust.** It keeps apart an application that is broken, careless or curious. It is no
  defence against somebody with a hole in the Linux kernel, in PostgreSQL, in Node or in Docker. On Virtax the wall
  around the machine is the vendor's.
- **MOCK keeps nobody out.** The applications of `checkout`, `inventory` and `payouts` share a process with their host, on MOCK
  and in a machine. Code written to deceive could forge their books. On MOCK, Node's permission model does not block the network.
  What is kept out are web pages, other users and other programs of this computer that do not go looking: the host takes a
  job only with a secret that was drawn for that process and handed over through a pipe.
- **An application owns its own data.** It can write what it likes into its tables, make a view that shows one role something
  else than another, or answer a request with a lie. The invariants judge what is in the database, whoever put it there.
- **An application can always spoil its own run.** It can hang, end, fill its memory or start processes up to the limit. That
  makes the outcome inconclusive, and is meant to.
- **An adapter's configuration is no secret in its machine,** and must hold none. It is part of the machine's command, and
  on this computer every user can see that in the list of processes for as long as a container runs.
- **Whoever may use Docker or the cluster's key can do anything to a run.** So can root in the machine, which is what `exec` is.
- **An address without `https` is not encrypted.** `VIRTAX_API` with a bare address goes to port 7400 as plain text, the key
  included. Use it from the server itself or a private network, and keep that port closed to everybody else.
- **A digest is no signature.** It finds a changed report. Whoever changes a report on purpose can work out a new digest.
- **After `kill -9` nobody cleans up a cluster.** Containers end by themselves. On Virtax go by the run's label:
  `node src/cli.ts leftovers --provider virtax` lists what has one, and removes nothing.

## Before a report gets out

Reports under `.forklab/` are private. They name machines, processes, connections and the build of the cluster. Git ignores them.
Their directories are made with mode 0700 and the files with 0600. Older ones keep the mode they had, and
`node src/cli.ts stored` says how many of them others on this computer can read.

`publish` writes a copy field by field. It publishes on its own only when every word in it is known to be made up: the
application, the data beside it, the trace, the repairs and the errors have to be those of this repository, which are held by
digests in [`src/evidence/known.ts`](src/evidence/known.ts). Then every single text in the copy, down to a note, a reason, a
check or a run's id, has to be one that these applications and RewindLens itself are known to write. The sentences are in
[`src/evidence/words.ts`](src/evidence/words.ts). What has no name in the copy's own form is left out, and a value of another
kind than its name says refuses the whole. A digest that fits decides nothing here: anybody can seal a changed report anew.

For anything else, such as an incident of your own, it writes a draft to
`.forklab/drafts/` and says what it does not know. Read all of it. Then `--reviewed <digest>` publishes that very text and no other.

In both cases it refuses what looks like an address, a path, an id, a token or a password. **That search knows forms, not
meanings.** It does not know a customer's name when it sees one, and your review is what stands between that and the public.

`view` puts whole reports into a page. Such a page is as private as they are.

## The machine image

It holds Docker's official PostgreSQL and Node images by digest, the packages that Alpine has fixed since by SHA-256, and `pg` from
a lock file. What was found in it before and after, and what a scanner cannot see, is in
[guides/postgres-guest.md](guides/postgres-guest.md#what-a-scanner-finds-in-it).
