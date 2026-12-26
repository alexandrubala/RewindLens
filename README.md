# RewindLens

Finds out **which events a failure needs**. RewindLens captures a running program just before its incident, with its memory
and its unfinished work, and then replays parts of what happened next, each on a fork of that same moment. What is left is
a short list of events that still gives the failure, and proof that it does not happen without any of them.

An agent that reads a log sees what came before a failure. It does not see what caused it. In the first demo a customer
is charged twice, and the recording holds a duplicate payment notice, the usual suspect. Replayed without it, the customer
is still charged twice. Three other events are what it takes.

*RewindLens is a working name. The folder, the repository, paths and labels still say ForkLab.*

> **Status: milestone 3. No diagnosis has run on a real cluster.** It runs on a provider labelled **MOCK**: real local
> processes, whose forks are rebuilt by replaying what led to the captured state. That shows the search, the judging and
> the repairs at work, and **nothing about capturing memory**. The Virtax path is written against the documented SDK and
> tested on simulated machines only. No live result is claimed anywhere.

## Run it locally

Needs Node 22.18 or later in the 22 line, and no `npm install`.

```bash
node src/cli.ts diagnose --exact --parallel 4
```

It exits with 0 and prints, among other lines:

```text
Full trace   13 events, gave the failure 2 times out of 2
Witness      3 events. No shorter part of this trace gives the failure: all 40 shorter ones that can happen were replayed, each at least once
  e03  payment.times-out O-1001
  e06  customer.submits O-1001 customer-a LAMP
  e09  risk.approves O-1001

Fresh start  invalid. e03 cannot happen: nothing was waiting for payment:O-1001

Interventions [fixture]              witness  recorded ordinary clean test
  reuse-unknown-reference            pass     pass     pass     pass      FIXES
  look-again-before-charging         FAIL     pass     pass     FAIL      DOES-NOT-FIX
  one-reference-per-order            FAIL     FAIL     pass     pass      DOES-NOT-FIX
  one-charge-per-customer-and-price  pass     FAIL     FAIL     FAIL      REGRESSION
```

The second incident goes through the same engine:

```bash
node src/cli.ts diagnose --incident inventory --parallel 4
```

Each diagnosis writes three files to `.forklab/diagnoses/<run>/`: `diagnosis.json` with the conclusions and the evidence,
`counterfactuals.md` with every replay as a table, and `events.jsonl` with everything in the order it happened. Check the
digests, diagnose again and compare (put the run's directory in place of `<run>`):

```bash
node src/cli.ts verify .forklab/diagnoses/<run>
```

All options and exit codes:

```bash
node src/cli.ts --help
```

Type check and tests need the dependencies:

```bash
npm ci
```

```bash
npm run check
```

## The two incidents

Both are **synthetic**, with a planted bug. Their traces are written by hand and are no recordings of real traffic.

**Checkout** (`fixtures/incidents/checkout`). The payment gateway has taken customer A's money, and its answer is late. The
capture is made right there: the checkout is a suspended function in memory, waiting for that answer. Then the wait times
out, which also lifts the guard against paying twice. A tries again, and is charged under a new reference. Meanwhile
others shop, and the gateway's notice comes late, and then once more.

**Inventory** (`fixtures/incidents/inventory`). One console is left. A cache refresh has read that number and is suspended
before it writes it. A buyer takes the console, the refresh puts the old number back, a second buyer takes it again, and
the database writes both.

What the repairs show, written in advance as fixtures:

| Repair | What a usual test would say | What the captured state says |
| - | - | - |
| Checkout: one reference per order | Passes a clean test | Fails. The money was taken under the old reference |
| Checkout: look again before charging | Passes on the recording | Fails on the witness. It worked only because a notice happened to come in time |
| Checkout: never the same amount twice | The double charge is gone | A second, genuine order is refused |
| Inventory: drop a late refresh | Passes a clean test | Fails. The refresh that is under way goes on in the old code |

## How a diagnosis goes

1. **Warm up** the application with ordinary events, and check that it is in the middle of something: money taken, an
   answer outstanding, a function suspended.
2. **Capture** it running, before the first event of the incident. One fork is made at once and then left alone.
3. **Confirm.** The captured state alone has to be clean. The full trace has to give the declared failure twice, with
   equal observations. If not, there is no search.
4. **Reduce** by delta debugging (ddmin). A group of events is tried together with what it depends on, and left out
   together with what depends on it, so nothing impossible is replayed. Answers are remembered.
5. **Recheck** the witness and every deletion from it, until each has two agreeing replays.
6. **Exact**, on request: every shorter admissible trace, shortest first.
7. **Fresh start:** the witness and the whole recording on an application that was never warmed up.
8. **Repairs**, applied to the captured process without a restart. Each is judged on the witness, on the recording, on
   ordinary business such as a second genuine order, and on a clean test. All of it first runs unrepaired, and no repair is
   judged unless that fails and passes where it should.
9. **Isolation:** the source and the fork that was left alone have to be the same process in the same state as before.

Every replay gets a fork of its own, which is removed before the next takes its place. A branch that cannot be removed ends
the search.

### Results of a replay

| Result | Meaning |
| - | - |
| `reproduces` | The declared failure, down to the order and the number of charges |
| `clean` | It ran through, and every invariant held |
| `other-failure` | It ran through, and something else broke |
| `invalid` | These events cannot happen without the others: something had nothing to act on |
| `inconclusive` | Nothing was learned: infrastructure failed, the application threw, replays disagreed, or the branch was not the captured moment |

The program inside a machine reports its raw books. The invariants are judged outside, by code that is not in the machine.
An exception never counts as a reproduction, even if the books look right.

## What "minimal" means here

- **`1-minimal`**: the witness gives the failure, and leaving out any one event, with whatever depends on it, does not.
  Claimed only when **every** such deletion was replayed twice, agreed, and gave an answer.
- **`global-minimum`**: no shorter part of this trace gives the failure. Claimed only with `--exact`, and only when every
  shorter admissible part was replayed and answered. Otherwise the report says up to which length that holds.
- **`reproduces`**: it gives the failure, and nothing more was shown. That is what a budget, a time limit, Ctrl-C or a
  failing cluster leave behind, and the outcome is then `inconclusive`.

And what no claim covers:

- **Only parts of this trace, in this order**, from this state, with this seed. Not reorderings, and not events nobody
  recorded.
- **There can be other witnesses.** The inventory trace has two commits, and either one will do.
- **It rests on replays being deterministic.** Disagreement is noticed only where something is replayed twice: the full
  trace, the witness and its deletions. Other traces are replayed once.
- **It rests on the declared dependencies.** One that is missing shows up as `invalid`. One too many hides traces that
  could have happened.
- **Needed is not guilty.** The customer's second click is needed for the double charge, and is not the bug.

## The evidence

`diagnosis.json` has two parts. `body` holds the conclusions, and its `digest` is the same for the same code, trace and
settings on the same provider, at any `--parallel`. `evidence` holds what differs each time. For every replay: the events
left out, the result, the invariants broken, the seed, the branch's machine and disk, the instance id of the process, a
digest of what was observed, the measured times of fork, replay and removal, and what the removal left.

The **instance id** is drawn when the application starts. A fork of memory still has it. So on Virtax every branch has to
show the source's id, the source's process id and the captured state before its replay counts. On MOCK the ids have to
differ, and the report says that forks were rebuilt.

## A trace of your own

Like `fixtures/incidents/checkout/trace.json`, for one of the two applications:

```json
{
  "schema": "rewind.trace/1", "incident": "checkout", "title": "…", "seed": 7,
  "failure": { "invariant": "one-charge-per-order", "subject": "O-1001", "found": 2 },
  "events": [
    { "id": "a", "action": "payment.times-out", "args": { "order": "O-1001" } },
    { "id": "b", "action": "customer.submits", "args": { "order": "O-1001", "customer": "customer-a", "sku": "LAMP" } },
    { "id": "c", "action": "risk.approves", "deps": ["b"], "args": { "order": "O-1001" } }
  ]
}
```

```bash
node src/cli.ts diagnose --trace my-trace.json
```

`deps` names earlier events that this one cannot happen without. The `seed` decides who goes first when one event wakes
several suspended tasks. Another application needs a module in `src/incidents/`, with its warm-up, its invariants and its
rehearsals. The engine stays as it is.

## Run it on a Virtax server

In this order. The **smoke test** shows on your cluster that a fork carries on with the memory and the disk of a running
machine. Only its evidence opens the rest: a **diagnosis** on microVMs, and the earlier **experiment** with repairs.

### 1. Check the host

The server needs Linux on x86-64 or arm64 with systemd, `/dev/kvm`, kernel 6.17 or later, glibc 2.34 or later, and 4 GiB
of memory or more, set up as in [Try Virtax on one server](https://docs.virtax.dev/setup/install/one-server). Ubuntu 24.04
starts on a kernel that is too old. Every cluster sends the vendor an hourly
[usage report](https://docs.virtax.dev/setup/licenses); turning it off takes a license.

```bash
uname -r && ls -l /dev/kvm && grep -m1 "address sizes" /proc/cpuinfo
```

On x86-64, look for **more than 36 bits physical**. This is not in the vendor's documentation. It was found while setting
up this project: on an Ivy Bridge Xeon, KVM refused a guest-physical region of 68 GiB, and 36 bits reach 64 GiB. A machine
that cannot start makes the smoke test fail with the cluster's own reason, and what was made is removed. So far that has
been tried on a simulated cluster only.

### 2. Install ForkLab there

Run it on the server itself, or on a machine in the cluster's own network: a bare address in `VIRTAX_API` is reached on
port 7400 without TLS. Copy this repository there, then in its folder, with Node 22.18 or later:

```bash
npm ci --omit=dev
```

### 3. Give it the cluster

| Variable | Value |
| - | - |
| `VIRTAX_API` | The server's address, bare: no port, no path. Or `https://` and a name, if the API is behind an ingress |
| `VIRTAX_API_KEY` | An API key. `virtax-install` leaves one in `.virtax-state/api-key`, in the folder it was run from |

Read the key from its file, so that it is not in the shell's history:

```bash
export VIRTAX_API=<server address>
```

```bash
export VIRTAX_API_KEY="$(cat <install folder>/.virtax-state/api-key)"
```

ForkLab reads these two variables and nothing else: no file, no default, no `vx` session. It never writes or prints the
key, and takes it out of any message that repeats it. Evidence holds the address only as a SHA-256, but **an error message
from the cluster may name an address**, so read the evidence of a failed run before you share it.

### 4. Smoke test

```bash
node src/cli.ts smoke --live
```

It makes one network and three machines, and removes them. In order, it:

1. boots a Node 22 image with egress off. The machine's own command is an HTTP service with a counter in a variable and a
   random id drawn when the process starts. It writes no file.
2. sees the counter at 0, raises it to 7, and writes a marker file to disk;
3. captures the running machine, copies the frozen boot disk twice, and starts two forks, each with egress off;
4. asks each fork first of all for its counter, process id, random id and marker. A fork that booted afresh has another id;
5. changes the counter and the marker in fork A only, then checks that the source and fork B are as they were;
6. removes everything that carries its label, also after a failure or Ctrl-C.

It exits with 0 if everything was shown, 1 if a check failed, 3 if it ended early, and 4 if something could not be removed.
Evidence goes to `.forklab/live/<run>/smoke.json`, with every event beside it in `events.jsonl`.

### 5. A diagnosis on microVMs

```bash
node src/cli.ts diagnose --provider virtax --proof .forklab/live/<run>/smoke.json
```

It needs room for the source, one fork that is left alone, and as many more as `--parallel` says, 4 at most. Every replay
forks and removes one machine. Without `--exact` that is a few dozen in all.

The proof has to be whole, live, passed in every check with nothing left behind, and made within the last 24 hours, through
the same `VIRTAX_API`, on the same cluster build, with the same image, SDK and capture code. All of that is checked before
anything is made. The capture code has not changed since commit `2a8493e`, so a proof made with that commit is accepted.

### 6. The earlier experiment on microVMs

```bash
node src/cli.ts run --provider virtax --proof .forklab/live/<run>/smoke.json
```

It takes the same proof.

### 7. Check that nothing is left

Everything ForkLab makes carries the label `forklab-run=<run>`, printed before the first machine is made. Cleanup removes
only what carries the label of its own run, then asks the cluster again and reports what is still there. If ForkLab itself
was killed, look for yourself:

```bash
vx machine list --label forklab-run=<run>
```

```bash
vx disk list --label forklab-run=<run>
```

```bash
vx network list --label forklab-run=<run>
```

Points are in `events.jsonl` as `resource.created`, with their ids, and in `vx point list`. Remove machines first, then
points, disks and the network:

```bash
vx machine stop <id> --force --wait
```

```bash
vx machine remove <id>
```

```bash
vx point remove <id>
```

```bash
vx disk remove <id>
```

```bash
vx network remove <id>
```

### What the evidence means

`smoke.json` keeps apart three things that are easily taken for one:

| Field | Says | Does not say |
| - | - | - |
| `client` | What this side was set up with | That any cluster exists. The SDK's `connect` succeeds with nothing at the other end |
| `cluster` | A cluster answered, with this build. The vendor's test fake is recognised and never `live` | That it can run or fork a machine |
| `proofs.memory` | `passed`: both forks carried on in the same process with the counter at 7. `failed`: a check says otherwise. `not-reached`: it was not shown either way | Anything about disks, isolation or egress, which have their own entries |

- **`passed` is worked out from the checks**, all of which have to be there. A missing one counts as not shown.
- **Timings are measured**, one sample each, by the clock of the machine ForkLab runs on, the way to the cluster included.
  They are no benchmark.
- **The disk proof** drops the fork's page cache before it reads the marker, since the cache comes along with the memory.
  If that was not possible, the summary says so.
- **The egress proof** is what the cluster says of each machine's network, plus one attempt from each fork to connect to
  `1.1.1.1:443`. A failed attempt is weak evidence: it also fails on a server with no internet.
- **The earlier experiment does not prove memory.** Its shop keeps its state in files. Its report names the smoke test
  that did. A diagnosis does check it, branch by branch, by the instance id.
- **The digest is no signature.** It finds a changed file. Whoever can write the file can also make one up.

## The earlier experiment: repairs side by side

```bash
node src/cli.ts run
```

It judges three repairs of another broken shop, one that keeps its state in files, each on a branch of its own.


`fixtures/checkout` is a **synthetic** shop with a planted bug. A customer pays, the payment gateway takes the money, and
its answer is lost. The shop treats that as a failed attempt, so when the customer retries it reserves stock again and
charges again under a new reference.

It runs the broken shop until exactly that point, a payment taken and in doubt, and captures it there.

| Candidate | What it does | Verdict |
| - | - | - |
| `root-cause` | Resumes the attempt whose outcome is unknown, under the same reference | accepted |
| `dedupe-by-amount` | Skips a payment that matches the customer and the amount. The double charge is gone, but so is the second of two genuine, identical orders | regression |
| `log-only` | Logs a warning. A no-op | not-fixed |

**Why capture and not just a test?** Dropping the attempt number from the payment reference looks like a clean fix, and it
passes on new orders. It fails on the captured one, whose payment was made under the old reference. A test in
`test/integration/experiment.test.ts` shows it.

### Fixture or AI-generated

Every candidate declares its `provenance`, which every report shows. The three here are `fixture`: written in advance,
by the coding agent that built this repository, with the bug known. They test this tool. They say **nothing** about how
well an agent repairs unknown bugs. `ai-generated` needs a model, a time and the SHA-256 of the prompt. The report shows
what is declared and cannot check it. This version calls no model.

To try a repair of your own, copy a directory in `candidates/`, change its `id` and code, and run again.

### How an experiment goes

1. **Provision** the source, run the broken program to its incident, and fingerprint every file.
2. **Capture** that moment as a point.
3. **Control:** fork it unrepaired. Every `defect` scenario has to fail and every `regression` scenario has to pass. If
   not, the experiment has no footing: no candidate runs, and the outcome is `inconclusive`.
4. **Candidates:** at most `--parallel` at once. Each gets its own fork, whose fingerprint has to equal the baseline
   before the patch goes in.
5. **Judge** the books (orders, charges, cents, stock), not what the program says about itself.
6. **Recheck:** the source has to be unchanged, and a fork made last has to match the first fingerprint.
7. **Clean up**, always, and list anything that could not be removed.

| Verdict | Meaning |
| - | - |
| `accepted` | The defect is gone and nothing else broke |
| `regression` | The defect is gone, and something that worked no longer does |
| `not-fixed` | The defect is still there |
| `invalid` | It could not be judged, through its own doing: a crash, a hang, a file it may not touch |
| `error` | The infrastructure failed. Says nothing about the candidate, and makes the run inconclusive |
| `not-run` | The experiment ended first |

## Architecture

```text
src/cli.ts                         diagnose, run, verify, smoke
src/causal/trace.ts                traces, and which parts of one can happen
src/causal/search.ts               the search and its claims, knows no application and no machine
src/causal/diagnosis.ts            one diagnosis: capture, replays, fresh start, repairs, isolation
src/causal/lab.ts                  the interface: start, capture, fork, send, release, cleanup
src/causal/report.ts               digests, summary, table of replays
src/incidents/                     the two incidents: warm-up, invariants, repairs, rehearsals
src/providers/mock/mock-lab.ts     MOCK for diagnoses, forks rebuilt by replay
src/providers/virtax/virtax-lab.ts microVMs for diagnoses, not yet run on a cluster
fixtures/rewind/                   what runs inside a machine: the application's host and scheduler, and the replayer
fixtures/incidents/                the two applications and their traces
src/experiment/run.ts              the experiment, knows no provider and no shop
src/experiment/verdict.ts          verdicts, pure functions
src/experiment/events.ts           event types and the JSON lines stream
src/experiment/report.ts           report, digest, summary
src/subjects/checkout.ts           the incident and the oracle
src/providers/provider.ts          the interface: provision, capture, fork, write, exec, evidence, cleanup
src/providers/mock/                MOCK
src/providers/virtax/virtax-run.ts       one run's machines, disks, points and network, and their removal
src/providers/virtax/virtax-provider.ts  the provider on top of it
src/live/smoke.ts                  the live smoke test and its checks
src/live/proof.ts                  what may vouch for a checkout run on Virtax
src/live/connection.ts             connects, and tells a cluster from the vendor's fake
fixtures/checkout/                 the broken shop, its state and the protected harness
fixtures/smoke/                    the counter service and the probe that run inside machines
candidates/                        repairs
```

### Decisions

- **The search is a pure module.** It asks one question, "what do these events give?", and is tested against brute force on
  random traces with dependencies, events that hide the failure, and several causes.
- **Unfinished work is really unfinished.** Applications wait in suspended functions, which exist in memory only. The host
  inside the machine is the scheduler: one event at a time, no timers, no files, ties broken by the seed.
- **Repairs meet the state as it is.** New code gets the old data, and work that is suspended goes on in the old code.
- **The code behind the smoke proof is left alone.** Removing one branch early is a file of its own beside it.
- **The oracle lives outside the branches.** A branch gets requests and returns raw books. The expectations stay on the
  host and are worked out by hand, not read from the program. Output counts only with that command's nonce, once, and
  from a start on the captured state.
- **Candidates are checked, not trusted.** They may write to `app/` only. Afterwards every file outside `state/` has to be
  the baseline plus the patch, or the verdict is `invalid`.
- **Evidence is read by the provider**, not reported by the command that ran.
- **The report is split.** `body` holds only what follows from the inputs, and `digest` covers it. Run id, times,
  parallelism and versions are in `run`, outside the digest. The same tree gives the same digest at any parallelism.
- **`live` is on every event and every report**, set by the provider, so no excerpt can pass for a live run.
- **One runtime dependency,** `virtax`, pinned and loaded only by the commands that need a cluster. Node 22 runs the
  TypeScript as it is, with no build. Install scripts are off in `.npmrc`.
- **The smoke test and the experiment share the code that captures and forks,** so the proof covers the path the experiment
  takes. The proof holds a digest of that code and lapses when it changes.
- **The probe reports, the host judges.** The program inside a machine is told no expectations.
- **Virtax forks get no way out.** A fork does not take over its source's egress rules: unless told otherwise, everything
  may leave. The provider gives every machine `egress: false`, forks included. A forked shop must never reach a real
  payment gateway.
- **Virtax cleanup goes by label**, so it also finds a machine whose creation ended in `outcome-unknown`. It checks the
  label again before each removal, and stops machines that never started, which the cluster would go on trying to start.
- **A machine that does not start is a failure with a reason:** the one the cluster gives.

## What is confirmed and what is not

| | |
| - | - |
| **Confirmed by tests here** | The search and its claims, against brute force. Both diagnoses, their refusals to claim, Ctrl-C and `kill -9` without leftover processes, on MOCK. For the earlier experiment: the verdicts, branch isolation, the parallel limit, equal digests, tamper detection, failure handling, Ctrl-C and cleanup, also on MOCK |
| **Confirmed on simulated clusters** | The smoke test and the provider compile against `virtax` 0.1.21 and run over its protocol on `virtax/testing`, the vendor's in-memory control plane. It has no machines, so the tests play their insides. The smoke test finds out forks that boot afresh, a counter restored in another process, missing or shared disks, shared memory, an open network, a machine that never starts, and leftovers |
| **Confirmed on simulated machines** | A diagnosis over the SDK's protocol. It refuses forks that boot afresh, forks in another process and forks that share memory, removes each branch with its disk before the next, and gives no machine a way out |
| **Confirmed as local processes** | The counter service and the probe, on macOS. No machine and no fork |
| **Not verified** | Anything on a real cluster: that a machine starts, capture and fork of a running microVM, memory carried into forks, any diagnosis, egress blocking, `node` found by `exec`, how `exec` reports its own timeout (`TODO(live)` in `virtax-provider.ts`), any speed |

## Limitations

- **MOCK captures no memory.** Diagnoses rebuild their forks from a known warm-up. A real incident has none that anybody
  could replay, and that is the case for forking memory. MOCK cannot make it.
- **Applications have to be written for the scheduler.** What waits has to wait for a key. RewindLens cannot yet take an
  ordinary program and steer its timers, threads and network.
- **The application and its host share a process,** and the gateway and the database are simulated in it as well. Code that
  sets out to deceive could forge the books.
- **Repairs are replayed once each,** and `fixes` means that these four rehearsals passed.
- **An image tag can move.** The smoke test records the digest the cluster booted, but the gate compares only the
  reference.
- **MOCK is not a security boundary.** Node's permission model keeps a branch from other files and from starting
  programs, but in Node 22 it does not block the network. Do not run code you do not trust on it.
- **A candidate shares a process with the harness.** Careless cheating is caught. Code written to deceive could still
  forge its books from inside. Moving the gateway out of the branch would close that.
- **The outside world is not forked.** Whatever a captured program talks to has to be simulated or blocked.
- **The digest is no signature.** It finds a changed report. It does not prove who made it.
- **An oracle is only as good as its scenarios.** `accepted` means that these six passed.
- **A killed ForkLab cleans nothing up.** After `kill -9`, delete `.forklab/sandboxes/` by hand, and on a cluster go by
  the label as above.
- One subject, one capture per run, whole-file patches, macOS tested. Linux should work and has not been tried.

## Planned benchmark

**Nothing has been measured yet, and there are no numbers here for that reason.** The question: on real microVMs, does
searching on forks reach a proven witness sooner than starting over each time, and does a cold test reach one at all?

| Arm | Each replay starts from |
| - | - |
| Fork | A fork of the captured machine, as built here |
| Clean restart | A new machine from the image, warmed up again. Not written yet |
| Cold test | A new machine that is not warmed up |

- **The same** traces, seeds, search, budget, concurrency, image and host for all arms, in alternating order, at least ten
  times each.
- **Reported:** time to a 1-minimal witness, time per replay split into start, replay and removal, number of replays, most
  machines at once, and how many replays were `invalid`. Medians and spread, with every `diagnosis.json` beside them.
- **It can go against forks.** The warm-ups here are five events or fewer and take milliseconds, so a restart may well win.
  The length of the warm-up is therefore varied, and the point where it turns is a result, whichever side it is on.
- **Only runs with `live: true` and an accepted smoke proof count.** Times from MOCK are never compared with anything.

## Next steps

1. **Run the smoke test** on a host whose processor can address more than 36 bits. Settle the `TODO(live)`.
2. **Run both diagnoses** there with its proof, and keep the evidence folders.
3. **Write the clean-restart arm** and run the benchmark.
4. **Repairs by an AI agent** that is given the witness, against one that is given the log.

## Sources

[Virtax](https://github.com/boxd-sh/virtax), its [TypeScript SDK](https://docs.virtax.dev/reference/typescript-sdk),
[points](https://docs.virtax.dev/concepts/points), [forking](https://docs.virtax.dev/build/fork) and
[isolation](https://docs.virtax.dev/build/isolate), read on 2026-12-26.
