# ForkLab

Time-travel debugging and parallel repair experiments for AI coding agents.

An agent that proposes a fix usually tests it on a clean checkout. The bug did not happen there: it happened in a running
system, with half-finished work in it. ForkLab captures the program **at the moment of the incident**, forks that moment
once per proposed repair, runs the repairs side by side, and has an independent oracle judge what each one really did.

> **Status: milestone 1, local only.** Everything here runs on a provider labelled **MOCK**: directories and Node
> processes, with no Virtax and no microVMs. The Virtax provider is written against the documented SDK but **has never
> run on a cluster**, and the CLI refuses to use it. No live results are claimed anywhere.

## Run it

Needs Node 22.18 or later in the 22 line. The demo has no dependencies to install.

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

Type check and tests need the development dependencies:

```bash
npm ci
```

```bash
npm run check
```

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
src/cli.ts                         run, verify
src/experiment/run.ts              the experiment, knows no provider and no shop
src/experiment/verdict.ts          verdicts, pure functions
src/experiment/events.ts           event types and the JSON lines stream
src/experiment/report.ts           report, digest, summary
src/subjects/checkout.ts           the incident and the oracle
src/providers/provider.ts          the interface: provision, capture, fork, write, exec, evidence, cleanup
src/providers/mock/                MOCK
src/providers/virtax/              Virtax, not yet run on a cluster
fixtures/checkout/                 the broken shop, its state and the protected harness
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
- **No runtime dependencies.** Node 22 runs the TypeScript as it is, with no build. `typescript`, `@types/node` and
  `virtax` are for development. Install scripts are off in `.npmrc`.
- **Virtax forks get no way out.** A fork does not take over its source's egress rules: unless told otherwise, everything
  may leave. The provider gives every machine `egress: false`, forks included. A forked shop must never reach a real
  payment gateway.
- **Virtax cleanup goes by label**, so it also finds a machine whose creation ended in `outcome-unknown`, and checks the
  label again before each removal.

## What is confirmed and what is not

| | |
| - | - |
| **Confirmed by tests here** | The verdicts, branch isolation, the parallel limit, equal digests, tamper detection, failure handling, Ctrl-C and cleanup, all on MOCK |
| **Confirmed against the vendor's SDK** | The Virtax provider compiles against the types of `virtax` 0.1.21, and the whole experiment passes over its protocol on `virtax/testing`, the vendor's in-memory control plane. In that test, commands run locally and the test itself copies files into forks, because the fake does neither |
| **Not verified** | Anything on a real cluster: capture and fork of a running microVM, memory carried into forks, egress blocking, exec timeouts, speed. See each `TODO(live)` in `src/providers/virtax/virtax-provider.ts` |

## Limitations

- **MOCK captures files, not memory.** The fixture keeps its state in files, so even a pass on Virtax would not show that
  memory was carried over. Milestone 2 needs a fixture that keeps its state in a running process.
- **MOCK is not a security boundary.** Node's permission model keeps a branch from other files and from starting
  programs, but in Node 22 it does not block the network. Do not run code you do not trust on it.
- **A candidate shares a process with the harness.** Careless cheating is caught. Code written to deceive could still
  forge its books from inside. Moving the gateway out of the branch would close that.
- **The outside world is not forked.** Whatever a captured program talks to has to be simulated or blocked.
- **The digest is no signature.** It finds a changed report. It does not prove who made it.
- **An oracle is only as good as its scenarios.** `accepted` means that these six passed.
- **A killed ForkLab cleans nothing up.** After `kill -9`, delete `.forklab/sandboxes/` by hand.
- One subject, one capture per run, whole-file patches, macOS tested. Linux should work and has not been tried.

## Next milestone: three real microVM branches

Goal: capture live state on a dedicated Linux host, fork it, and judge the three candidates on real microVMs.

1. **Host.** One dedicated server of your own, x86-64 or arm64, with `/dev/kvm`, kernel 6.17 or later, glibc 2.34 or
   later and at least 4 GiB of memory, set up as in
   [Try Virtax on one server](https://docs.virtax.dev/setup/install/one-server). Ubuntu 24.04 starts on a kernel that is
   too old. Every cluster sends the vendor an hourly
   [usage report](https://docs.virtax.dev/setup/licenses); turning it off takes a license.
2. **Settle each `TODO(live)`** with a small script per question, starting with egress, tried from inside a fork.
3. **A live fixture.** Keep the payment in doubt in the memory of a running process, so that only a fork with memory can
   reproduce the incident. MOCK then has to fail on it, which proves that the test tests something.
4. **Open the CLI's gate:** `--provider virtax`, with `VIRTAX_API` and `VIRTAX_API_KEY` from the environment and never
   from a file in the repository. `virtax` becomes a runtime dependency.
5. **Run** the control and the three candidates on microVMs, keep the event log and the report, and check with
   `vx machine list`, `vx point list`, `vx disk list` and `vx network list` that nothing is left.

Done means: `live: true` in the report, `capturesMemory` proven by the new fixture, the expected three verdicts, and an
empty cluster afterwards. AI-generated candidates come after that.

## Sources

[Virtax](https://github.com/boxd-sh/virtax), its [TypeScript SDK](https://docs.virtax.dev/reference/typescript-sdk),
[points](https://docs.virtax.dev/concepts/points), [forking](https://docs.virtax.dev/build/fork) and
[isolation](https://docs.virtax.dev/build/isolate), read on 2026-12-26.
