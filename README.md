# ForkLab

Time-travel debugging and parallel repair experiments for AI coding agents.

An agent that proposes a fix usually tests it on a clean checkout. The bug did not happen there: it happened in a running
system, with half-finished work in it. ForkLab captures the program **at the moment of the incident**, forks that moment
once per proposed repair, runs the repairs side by side, and has an independent oracle judge what each one really did.

> **Status: milestone 2, ready for a host, not yet run on one.** The demo runs on a provider labelled **MOCK**:
> directories and Node processes, with no Virtax and no microVMs. The live smoke test and the Virtax provider are written
> against the documented SDK and tested on simulated clusters only. **Neither has run on a real cluster**, and no live
> result is claimed anywhere.

## Run it locally

Needs Node 22.18 or later in the 22 line. The demo needs no `npm install`.

```bash
node src/cli.ts run
```

It exits with 0 and prints, among other lines:

```text
Provider   MOCK: local directories, no Virtax and no microVMs
  control           defect 0/2  regression 4/4  incident reproduced
  dedupe-by-amount  defect 2/2  regression 3/4  REGRESSION [fixture]
  log-only          defect 0/2  regression 4/4  NOT-FIXED [fixture]
  root-cause        defect 2/2  regression 4/4  ACCEPTED [fixture]
```

Each run writes `report.json` and `events.jsonl` to `.forklab/runs/<run>/`. Check a report's digest, run the experiment
again and compare (put the run's directory in place of `<run>`):

```bash
node src/cli.ts verify .forklab/runs/<run>
```

Events as JSON lines on standard output, three branches at once:

```bash
node src/cli.ts run --json --parallel 3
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

## Run it on a Virtax server

Two steps, in this order. The **smoke test** shows on your cluster that a fork carries on with the memory and the disk of
a running machine. Only its evidence opens the second step, the **checkout experiment** on microVMs.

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

### 5. The checkout experiment on microVMs

```bash
node src/cli.ts run --provider virtax --proof .forklab/live/<run>/smoke.json
```

It is refused, before anything is made, unless the proof is whole, live, passed in every check and left nothing behind,
and was made within the last 24 hours, through the same `VIRTAX_API`, on the same cluster build, with the same image, SDK
and capture code.

### 6. Check that nothing is left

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
- **A checkout run does not prove memory.** Its shop keeps its state in files. Its report names the smoke test that did.
- **The digest is no signature.** It finds a changed file. Whoever can write the file can also make one up.

## The incident

`fixtures/checkout` is a **synthetic** shop with a planted bug. A customer pays, the payment gateway takes the money, and
its answer is lost. The shop treats that as a failed attempt, so when the customer retries it reserves stock again and
charges again under a new reference.

ForkLab runs the broken shop until exactly that point, a payment taken and in doubt, and captures it there.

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
by the coding agent that built this repository, with the bug known. They test ForkLab. They say **nothing** about how
well an agent repairs unknown bugs. `ai-generated` needs a model, a time and the SHA-256 of the prompt. ForkLab reports
what is declared and cannot check it. This version calls no model.

To try a repair of your own, copy a directory in `candidates/`, change its `id` and code, and run again.

## How an experiment goes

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
src/cli.ts                         run, verify, smoke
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
| **Confirmed by tests here** | The verdicts, branch isolation, the parallel limit, equal digests, tamper detection, failure handling, Ctrl-C and cleanup, all on MOCK |
| **Confirmed on simulated clusters** | The smoke test and the provider compile against `virtax` 0.1.21 and run over its protocol on `virtax/testing`, the vendor's in-memory control plane. It has no machines, so the tests play their insides. The smoke test finds out forks that boot afresh, a counter restored in another process, missing or shared disks, shared memory, an open network, a machine that never starts, and leftovers |
| **Confirmed as local processes** | The counter service and the probe, on macOS. No machine and no fork |
| **Not verified** | Anything on a real cluster: that a machine starts, capture and fork of a running microVM, memory carried into forks, egress blocking, `node` found by `exec`, how `exec` reports its own timeout (`TODO(live)` in `virtax-provider.ts`), any speed |

## Limitations

- **MOCK captures files, not memory,** and the checkout fixture keeps its state in files. Only the smoke test shows that
  memory is carried over.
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

## Next steps

1. **Run the smoke test** on a host whose processor can address more than 36 bits. Settle the `TODO(live)`.
2. **Run the checkout experiment** there with its proof, and keep both evidence folders.
3. **A checkout incident in memory.** Keep the payment in doubt in a running process, so that only a fork with memory can
   reproduce the incident. MOCK then has to fail on it, which proves that the test tests something.
4. **AI-generated candidates** after that.

## Sources

[Virtax](https://github.com/boxd-sh/virtax), its [TypeScript SDK](https://docs.virtax.dev/reference/typescript-sdk),
[points](https://docs.virtax.dev/concepts/points), [forking](https://docs.virtax.dev/build/fork) and
[isolation](https://docs.virtax.dev/build/isolate), read on 2026-12-26.
