# For a reviewer

What you can check yourself, in the order in which it is worth your time, and what you would have to take our word for.

You need Node 22.24.0 or later in the 22 line. The first part needs no `npm install`, no key, no Docker and no network, and nothing leaves your computer.
It runs on **MOCK**: the same search on the same incidents, with every fork built again from the start. Only a cluster can show captured memory.

## 1. Two minutes, without installing anything

**Find the cause, and rule out everything shorter.** About 20 seconds on a laptop. It ends with exit code 0.

```bash
node src/cli.ts diagnose --exact --parallel 4
```

Look for three lines: the witness of 3 events out of 13, `40` shorter traces ruled out *each by 2 replays that agreed*, and one repair of four with `FIXES`,
with 2 replays that agreed behind every cell of that table.

**Have the report checked.** Give it the directory that was printed. About 25 seconds, exit code 0.

```bash
node src/cli.ts verify .forklab/diagnoses/<run>
```

`Intact` compares digests. `Recounted` works the claim out again from the single replays and does not read the summary. `Reproduced` is a second diagnosis with
the same digest.

**See it decline.** With 60 replays it cannot try all pairs. It ends with `INCONCLUSIVE` and exit code 3. It still says that each of the three events is needed, since that was shown, and that shorter
traces were ruled out *up to 1 event only*.

```bash
node src/cli.ts diagnose --exact --budget 60 --parallel 4
```

**Change a report.** Open its `diagnosis.json`, alter anything in it, and verify it once more: `CHANGED`, exit code 5. Someone who works out the digests anew as well gets
`DIFFERENT` from the recount, as [`confidence.test.ts`](../test/unit/confidence.test.ts) shows for shorter traces and [`rehearsal.test.ts`](../test/unit/rehearsal.test.ts) for repairs: replays that are missing, moved to another fork,
hidden under another name or made to disagree.

**Look at it.** This writes one HTML file and prints its path. The page counts the claim once more, with code of its own.

```bash
node src/cli.ts view .forklab/diagnoses/<run>
```

### Count the recorded replays, without running anything

[`docs/judge`](../docs/judge/README.md) has every single replay of the two diagnoses of `orders` and of the one of `holds` that version 7 made on real Virtax, a row each. This counts them again in less than a second. It has code of its own,
and reads nothing but that directory:

```bash
node docs/judge/recount.mjs
```

Look for `ADDS UP` three times, `70 of 70 ruled out, by 140 replays` for `orders`, and `49 of 49 … by 98` for `holds`. Delete a row, give two rows the same branch, or call a repair good that is not: it says which claim no longer holds.
The files are these, by their SHA-256:

| File | SHA-256 |
| - | - |
| `orders-1.json` | `20ae0c576ee1365426e47a441995e00202dad16c0f23ca17859738a10b7ebbbf` |
| `orders-2.json` | `44db32c3d8a3eaed69a72a4493bbe5889bae2b01c0a009f9ecb842ce3ba3c0ca` |
| `holds.json` | `67f2701f057838bd830e7ea9bb27ed28063012ea3a13ecf3c4012f233e63579c` |

**It shows that the rows add up, and not that they are true.** The files are copies without the names of machines, processes and the cluster, and nobody signed them, neither we nor Virtax. For the tests of the repairs a row does not say which events were played,
so there only the number of rows, that they agree, and the verdict that follows can be counted. [What else it cannot show](../docs/judge/README.md#what-it-cannot-show) is said beside it.

## 2. A real PostgreSQL, with Docker

```bash
npm run guest:build
```

```bash
node src/cli.ts diagnose --incident orders --provider container --exact --parallel 4
```

```bash
node src/cli.ts diagnose --incident holds --provider container --exact --parallel 4
```

Two to three minutes for the first and about one for the second. Both end with 3 events of 14. In `orders` the fault is inside an open transaction, in `holds` it is
[between two that are committed](woocommerce-70974.md). PostgreSQL is real, and still no memory is captured: the report says `not live`.

## 3. All tests

```bash
npm ci
```

```bash
npm run check
```

```bash
npm run test:postgres
```

## How it can be repeated, when programs are not deterministic

**A gate** is a place in the application's source where a request waits until the trace lets it go on. So which of two requests is first is decided by the trace, and by no clock.
A wait of any length changes nothing about it, which is why a repair that only waits does not pass.

**Between two gates** nobody steers anything: threads, timers and PostgreSQL go their own way. That is why nothing rests on one replay. For every claim of a diagnosis that is `strict`

- there are at least two replays, each on a fork that was used for nothing else;
- they have to agree on the verdict **and** on what was observed, down to the rows;
- one that fails, or is not the captured moment, counts for nothing;
- a disagreement is never outvoted. The question stays open, and what rests on it is not claimed.

That holds for the witness and every deletion from it, for every shorter trace, for each test of each repair, for the same without a repair, and for the fresh starts. Only steps on the way that no claim rests on are replayed once.

Two that agree are **no probability**. What fails once in a thousand times can pass for clean twice, and a repair that fails as rarely can pass its tests twice.

## Who decides what a failure is

The search knows five answers, `reproduces`, `clean`, `other-failure`, `invalid` and `inconclusive`, and nothing about shops. What is right and wrong comes from the incident:

| | Who says it | Where |
| - | - | - |
| What was observed | The machine: raw rows and answers, no verdict | `observe` in [`adapter.json`](../fixtures/incidents/holds/adapter.json) |
| What must always hold | The incident: SQL, asked by a role that can write nothing | `invariants` in the same file |
| That the SQL is right | The incident once more, from the raw rows and outside the machine. Two judges that disagree are no judge | `judge` in [`holds.ts`](../src/incidents/holds.ts) |
| Which failure is looked for | The trace, by invariant, subject and number. Another one is `other-failure` | [`trace.json`](../fixtures/incidents/holds/trace.json) |

**A repair has four rehearsals**, with expectations that were worked out by hand and not read from the program: the witness, the whole recording, ordinary business, and a fresh start. The first three begin at the captured
moment.

**What the same looks like without a repair** is shown in two places, and they are not the same thing:

| | What runs | What for |
| - | - | - |
| The baseline of the search | Nothing at all, and the whole recording, before anything is left out | The captured moment is clean by itself, and the recording gives the failure. If not, there is no search |
| Three controls, after the search | The witness, ordinary business and the test on a fresh start | The tests tell the broken program from a good one: the witness and the fresh start have to fail, and ordinary business has to pass. If not, no repair is judged |

There is no fourth control. The whole recording without a repair is the second line of the baseline, on forks of the same moment, and would only be played again.

**A repair has a verdict** when all four of its rehearsals have an answer, and each answer is at least two replays, on branches of their own, that agree on the result, on which checks failed and with what,
on what could not happen any more, and on the observation. One replay that fails, hangs or differs leaves *that* repair `INCONCLUSIVE`, whatever else it passed. The others keep their verdicts, and the diagnosis as a whole ends as inconclusive.
A control that does so leaves all of them without one.

So an oracle that forgets a rule misses what breaks it. `fixes` means that these four passed, and no more.

## What vouches for which file

| File | What there is | What you know then |
| - | - | - |
| The evidence of a smoke test, after `attest` | A signature (Ed25519). With `--trust` a run accepts one key and no other | Who signed it, if you know whose key it is. It is **the operator who signs**, the person who ran the test, and not Virtax |
| The same without `attest` | Digests, and checks that have to add up | That nothing was changed by accident. The run says `NOT SIGNED` |
| Every diagnosis and benchmark | Digests, and a claim that can be counted again. **None of them is signed** | That it fits together, and not who made it |
| [`docs/evidence.json`](../docs/evidence.json), [`docs/projection.json`](../docs/projection.json) | Taken field by field from private reports, whose digests they name | What we say was in them. **You cannot check it**, since the reports name machines and a cluster and are not public |
| The three copies in [`docs/judge`](../docs/judge/README.md) | Every replay as a row, without those names, and the digest of each file | That the claims follow from the rows. Not that the rows are true, and not what was left out |

Both smoke tests of version 7 were signed, and the signatures hold against the operator's key. The five runs after them name those very tests by digest. The signed files name the cluster and
are private, so for you this is our word as well.

A person with a Virtax cluster of their own can do the live part again: [Run it on a Virtax server](../README.md#run-it-on-a-virtax-server).

## What was run where, and by which version

| | What ran | What it shows, and what not |
| - | - | - |
| **Real Virtax** 0.1.21, version 7 (`4de835e`) | `orders` twice and `holds` once on PostgreSQL 17.12, by the strict rule. Two signed smoke tests, a reproduction, and the prepared-disk benchmark | Captured memory, and the claims of version 7. All shops are synthetic |
| **Real Virtax**, versions 6 and before | As listed in the [README](../README.md#recorded-on-real-virtax--26-and-27-december-2026) | Most of the shorter traces were replayed **once**, and so was each test of a repair, each control and each fresh start. That was the rule then, and `verify` still holds such a report to it |
| **Local Docker** | `orders` and `holds` on the same PostgreSQL. And, apart from RewindLens, [WooCommerce 11.3.0](woocommerce-70974.md): the last unit was sold twice in 6 of 6 rounds with the gate after the status, and in 0 of 6 with the gate before it | No captured memory. **WooCommerce never ran on Virtax**, and `holds` is our model of the race and not its code |
| **MOCK** | All that part 1 above starts | The search and its claims. No machine, no captured memory, no speed |

**The speed** is of one synthetic workload: 1,000,000 journal entries, six pairs, two replays at once, on one host with hard disks. Starting again took [2.98 times as long as forking](prepared-disk-benchmark.md),
by the median pair, and 2.60 times with the shared disk's preparing charged in full to each side. Neither is a promise for other work.

**The tests** were counted on `4de835e` by the person who validated it and not by whoever wrote them: 1,230 of 1,230, one after the other in 1,014.98 seconds, none failed, cancelled or skipped.
What this repository gained after that commit is not in the count.
