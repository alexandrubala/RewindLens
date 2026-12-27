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
| The source, and every other fork | A fork on Virtax | A network of its own for each machine. The smoke test tries it, with a control |
| This computer's memory | What runs in a machine on Virtax | Limits on how much of a command's output, how many names and how large a file is taken, looked at before it is kept |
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
- **How machines are kept apart on Virtax is the vendor's work.** RewindLens asks for a network for each machine and for no
  egress, and looks at what the cluster says it made. Whether that holds, only the smoke test on your cluster shows, and for one
  TCP port. The vendor's documents say that a machine on such a network still gets answers from the gateway for DNS, DHCP and
  ARP, that names other than its own network's are refused, and that it can reach the host services an operator has added. They
  name no metadata service and say nothing of IPv6, so neither is claimed here: what a machine takes for its addresses and name
  servers is in the evidence, under `probes`.
- **A snapshot is a copy of everything.** Memory, disks and the environment of every process are in the point, in every fork, and
  in the storage of the cluster, for whoever may use its key. RewindLens refuses [data that nobody declared to be made up, an image
  that it does not know, and what looks like a secret](README.md#5-a-diagnosis-on-microvms), but does not look into an image's files.
  [What to put on a cluster](#what-to-put-on-a-cluster) follows from that. The vendor documents no end
  date for a point. So each thing of a run is labelled `forklab-expires`, a day after the run began, and `leftovers` calls it
  overdue after that. Nothing is removed by the date alone: `recover` does it, on your word.
- **Removed is not erased.** After a removal the cluster no longer lists a point or a disk. What its workers or its storage
  still hold of it, and whether that is encrypted, is not known here and not claimed. For data that must be gone for certain, do
  not put it there.
- **Ready is not kept for good.** By the vendor's documents a flush in a machine waits only for the storage server on its worker,
  and a worker that dies can lose what it had not pushed. The SDK has no digest of what a disk holds, so nothing here claims that
  one was compared. What the cluster itself calls doubtful is not used.
- **An address without `https` is not encrypted.** It is refused unless `VIRTAX_PLAINTEXT` names one of two exceptions, and then
  [the key goes there as plain text](#the-key-of-a-cluster). Whoever can listen in that private network can read it.
- **A digest is no signature.** It finds a changed report. Whoever changes a report on purpose can work out a new digest.
- **After `kill -9` nobody cleans up a cluster.** Containers end by themselves. On Virtax nothing ends by itself, and no time
  limit can be set there. `node src/cli.ts recover` lists the runs of this computer that ended early, and
  [removes what is left of one](#what-a-killed-run-leaves) once you have confirmed its plan.
- **A run that cannot write its log ends.** On a full disk nothing new is begun, what is running is waited for, everything is
  removed, and the outcome is `inconclusive` with exit code 3. The log then stops in the middle.
- **What a cluster says of a failure is kept, with less in it.** Every call that failed or had to be asked again is in the log as
  `call.problem`: what it was for, the SDK's class and code, how often and how long it was tried, and whether it was refused, was
  never sent, or may have been carried out. From the words that come with it, the key, the cluster's address, and what has the form
  or the name of a secret are taken out. That goes by form and name, so a password in the middle of a sentence is not found. What
  your own application prints loses the key and the address alone, since it is evidence. Read a log before you give it away.
- **A call that got no answer may still be carried out.** It is ended at its deadline, and the server is told. What Virtax does
  with it then is not documented. So such a thing is looked for, and reported as unknown when it does not show up.

## What to put on a cluster

**Nothing that must not be copied.** Every fork starts with the whole state of the first machine, and has to: to take the
application's or PostgreSQL's memory apart before a capture would change the moment that is to be captured. So nothing is
cleaned there, and what counts is what gets in.

- **Use made-up data, or take out what is about people and what is secret on your own computer,** before the first command here
  reads it. RewindLens makes nothing anonymous. `"synthetic": true` is a declaration: it decides what is asked and what a report
  says, and it is no proof that anybody checked. A real order with another name in it is still a real order.
- **A secret has to be left out before the capture.** After it, the secret is in the point, in every fork, and in the storage of the
  cluster. If one got there, take it for known: revoke it, then remove the run. To remove it is not enough.
- **An image is yours to know.** `--own-image` says that you know its files and its environment. Nobody here has scanned them.
- **One person or team for one cluster.** This is a tool to run on a cluster of your own, and no service for many customers: whoever has
  the cluster's key can read every point on it, there are no accounts and no walls between runs of different people, and the
  journals are files on one computer. Do not offer it to others over a network as it is.
- **What is not promised:** that every secret is found in a text, that memory was searched, that an image is clean, or that
  removed means erased. For the last, see above.

## The key of a cluster

- **Encrypted unless you say otherwise.** With `https://` the SDK checks the certificate against the authorities that this
  computer trusts, before it sends the key. `NODE_TLS_REJECT_UNAUTHORIZED=0` is refused. For an authority of your own, name its
  certificate in `NODE_EXTRA_CA_CERTS`.
- **`VIRTAX_PLAINTEXT=loopback`** lets the key go to an address of this computer only. That is how it runs on the server itself,
  and through a tunnel, as with `ssh -N -L 127.0.0.1:7400:127.0.0.1:7400 <server>`, if the API listens there.
- **`VIRTAX_PLAINTEXT=private`** also lets it go to private addresses: those of RFC 1918 and RFC 6598, link-local ones, and unique local ones of
  IPv6. Use it for a network that only its administrators are in. A public address is refused in both cases.
- The addresses are looked at each time that the SDK is about to call one. It asks a control node who leads and follows the
  answer, so a cluster that names a public address as its leader is talked to through the address you gave.
- **Use a key of its own,** with an end: the SDK documents `access.createKey({ name, expires })` and `access.revokeKey`. It
  documents no key that is limited to a label or to some calls, so none is assumed here: such a key can do what its person can. Port 7400 should be closed to everybody who has no business there.
- RewindLens changes no key and no firewall.

## What a killed run leaves

A run on a cluster writes each thing into `.forklab/journals/<run>.jsonl` before it asks for it, and the answer after it. No run on
a real cluster begins without that file, and when it cannot write there, it makes nothing more. All that it makes carries two
labels: the run's, and a random one that stands in that journal alone.

A thing is called gone when the cluster was asked for it by its id and said that it has none such. That a list lacks it, that its
removal was answered, or that something in between says "not found" is not enough. Whatever is not shown to be gone stays open in
the journal, is in the receipt of the run, and makes its exit code 4.

`recover <run>` compares the journal with the cluster and prints a plan. It removes nothing. With `--confirm` and the digest of
that very plan it removes the things named in it, by their ids, and nothing else: not what merely has the run's label, not what
the journal does not know, nothing of a run whose process may still be going, and nothing on another cluster. If anything has
changed since, the digest does not fit and you get the new plan.

- **One at a time.** Whoever removes something claims the journal first, with a line in it, and then reads it and asks the cluster
  once more. A claim is taken over only from a process of this computer that is shown to have ended.
- **Silence is no end.** That a process has ended can be seen only on its own computer, and only outside of other containers. A run
  begun elsewhere is refused, for however long nothing was heard of it, unless its journal has its own last word. Two
  computers that share a `.forklab` directory need different names.
- **What had no answer stays open.** Virtax documents no time after which a call does nothing any more, and its events name no names.
  So nothing here can show that a machine will not come after all, and no time that passes closes such an entry. If you can
  show it, as from the cluster's own records, `--not-made "<how you know>"` beside `--confirm` closes it on your word. The journal
  keeps that apart from what was seen to be gone, with what you wrote, and `recover` goes on naming the run.
- **Nothing does this by itself.** There is no timer, and a label or a date removes nothing. The README says
  [how to look regularly](README.md#looking-for-leftovers-regularly) with commands that only read.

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
