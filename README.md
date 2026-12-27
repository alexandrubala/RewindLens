# RewindLens

Finds out **which events a failure needs**. RewindLens captures a running program just before its incident, with its memory
and its unfinished work, and then replays parts of what happened next, each on a fork of that same moment. What is left is
a short list of events that still gives the failure, and proof that it does not happen without any of them.

An agent that reads a log sees what came before a failure. It does not see what caused it. In the first demo a customer
is charged twice, and the recording holds a duplicate payment notice, the usual suspect. Replayed without it, the customer
is still charged twice. Three other events are what it takes.

## Built during the Virtax Holiday Hackathon

RewindLens began on 26 December 2026 ([initial commit](https://github.com/alexandrubala/RewindLens/commit/fd35dcd)) and the project-specific implementation, fixtures, tests, live experiments, evidence viewer and contest demonstration were built during the 21 December–2 January hackathon. Development was AI-assisted; the evidence is from actual recorded runs. Virtax, the SDK, PostgreSQL, Node.js, Docker and other third-party dependencies and tools are pre-existing, used under their respective licenses. The WooCommerce reference check uses the official upstream package under its own license; its code is not part of our synthetic `holds` fixture.

## Judge it in 60 seconds

**[Watch the V7 contest film, 2:51 (MP4)](https://github.com/alexandrubala/RewindLens/releases/download/demo-v7/rewindlens-demo-v7.mp4)** · [release and captions](https://github.com/alexandrubala/RewindLens/releases/tag/demo-v7)

**[Open the recorded demo](https://alexandrubala.github.io/RewindLens/)** and press *See it in 30 seconds*: one open PostgreSQL transaction, captured and carried into its forks. Then pick events yourself. The page looks up what real Virtax runs
of version 7 and of earlier ones recorded, each with its version. Nothing runs in it, and where nothing was recorded it says so.

Then let it find a cause on your computer. It takes about 20 seconds, Node 22.24.0 or later in the 22 line, and no installation, key or network:

```bash
node src/cli.ts diagnose --exact --parallel 4
```

| Look for | It means |
| - | - |
| `Witness 3 events` | Of 13 recorded events, these three are enough for the double charge |
| `all 40 shorter ones … ruled out, each by 2 replays that agreed` | Nothing shorter does it, and none of that rests on a single replay |
| `one-reference-per-order … DOES-NOT-FIX` | A repair that passes a clean test and fails on the captured state. Each cell of that table is two replays that agreed as well |
| `not live` | It ran on **MOCK**, which builds every fork anew. Only a cluster shows captured memory |

Three things are told apart everywhere here, and none of them stands in for another:

| | What ran | Memory captured |
| - | - | - |
| **Real Virtax** 0.1.21 | The shops of this repository, `orders` and `holds` on PostgreSQL 17.12 among them. All of them are synthetic | **Yes** |
| **Local Docker** | The same two shops, and apart from them the official WooCommerce 11.3.0 with a gate and without RewindLens | No |
| **MOCK** | What the command above starts. No machine at all | No |

`node src/cli.ts verify .forklab/diagnoses/<run>` counts the claim again from the single replays, and diagnoses a second time. With `--budget 60` the same diagnosis ends as
`INCONCLUSIVE`, since what was not shown is not claimed. `node docs/judge/recount.mjs` counts the three PostgreSQL runs of version 7 on Virtax again, from [every single replay of them](docs/judge/README.md),
offline and in a second. It shows that the rows add up, and not who made them. **[guides/review.md](guides/review.md)** has all of this step by step, with what to expect and what you would have to take our word for.

## How it works

```text
   1  MACHINE    a microVM runs the application, and PostgreSQL, up to the middle of something
        |
   2  POINT      memory, processors and disk, captured at one instant
        |
        +----------------+----------------+----------------+
        |                |                |                |
   3  FORK             FORK             FORK             FORK       each goes on from that point, on its own copy of the disk
   4  NETWORK          NETWORK          NETWORK          NETWORK    each has one to itself, with no way out
        |                |                |                |
    all events       without A        without B       all events, with a repair
        |                |                |                |
        +----------------+----------------+----------------+
                                 |
      COMPARED    outside the machines, from raw rows: same moment, other events
                                 |
                  the events it takes, what is ruled out, and which repair holds
```

The four on the left are Virtax's. The comparison is what RewindLens adds, and it is only as good as this: **all branches begin at the very same moment**, so what differs in the end comes from the events.

- **Order comes from gates, and not from the clock.** The application waits at chosen places until the trace lets it go on. What lies between two gates is not steered, so each claim needs replays that agree.
- **The search knows no shop.** What is right and wrong is said by the incident, from the raw books and outside the machine. With PostgreSQL that is SQL, and the overselling counted a second time from the rows. A repair has to pass four rehearsals, worked out by hand.
- **What it is not:** it cannot be pointed at any program from outside, all incidents here are synthetic, and `fixes` means that four rehearsals passed. See [Limitations](#limitations).
- **What vouches for the evidence:** smoke tests can be signed. Diagnoses and benchmarks have digests only, which show a change and not who made them.

<!-- evidence:summary -->
> **Recorded on real Virtax on 26 and 27 December 2026, each by the version named below.** Version 7 asks each shorter selection and each
> test of a repair for two replays that agree, on forks of their own. With it `orders`, on a real PostgreSQL, went from 14 events to
> exactly 3, in two whole runs with the same conclusions: 70 shorter selections ruled out by 140 replays, and 22/22 tests of repairs, controls and fresh starts confirmed by 44. 184/184 forks had all 17 marks of the captured moment.
> `holds`, our own small model of a race that others reported against WooCommerce, went from 14 to exactly 3, and two of its five repairs
> hold. WooCommerce itself did not run on Virtax.
> Earlier versions, with one replay for most shorter selections, took `checkout` from 13 events to exactly 3 and `inventory` from 12 to 4 (1-minimal).
> Version 7 made and removed 2,235 resources in seven runs, and left none.
> **Speed, for one synthetic workload:** starting again took 2.98× as long as forking on version 7, where both arms copied a disk that was prepared once,
> and 2.74× as long on version A, where every start made its disk from the image. These are two comparisons with different opponents,
> each of one trace on one host. They are no promise for other work. All incidents are synthetic. The local **MOCK** provider builds state
> anew, and is no evidence of captured memory or of speed.
<!-- /evidence:summary -->

Earlier demonstration films: [V6](https://github.com/alexandrubala/RewindLens/releases/tag/demo-v6), [V5](https://github.com/alexandrubala/RewindLens/releases/tag/demo-v5) and [V3](https://github.com/alexandrubala/RewindLens/releases/tag/demo-v3)

## Recorded on real Virtax — 26 and 27 December 2026

The incidents are **synthetic, deliberately constructed fixtures**, not production incidents or customer traffic. The microVMs and the in-flight RAM snapshots are real: Virtax 0.1.21 on a dedicated 4-core Linux x86-64 host with hard disks.

<!-- evidence:runs -->
Every figure here is taken from a report of its run by [scripts/build-evidence.ts](scripts/build-evidence.ts) and is in
[docs/evidence.json](docs/evidence.json). The reports themselves name machines and a cluster, and are not public. Nine versions made them,
and **a run says nothing about a later version**, the code beside this file included:

- **A**, before the guest was hardened: `2a8493e` to `f8bc151`
- **B**, the comparison on a prepared disk: `56698dd`
- **C**, the hardened guest: `b1ebe39`
- **D**, the code after its audit: `952b4a9`
- **E**, Virtax resilience and recovery: `f4f513a`
- **F**, bounded calls, signed evidence and the local tenant broker: `1035462`
- **G**, corrected prepared-disk content reader: `ff3da42`
- **H**, strict capture provenance, protected agent attestation and automatic crash recovery: `afd0b72`
- **I**, every shorter trace, repair and control confirmed by replays that agree, and a second case on PostgreSQL: `4de835e`

| Diagnosis | Version | Run | Result | Replays | Time | Cleanup |
| - | - | - | - | -: | -: | - |
| checkout | A `0ccf295` | `20261226T130742Z-415ba209` | 13 → 3, the global minimum for this trace: all 40 shorter selections that can happen were replayed | 99 | 222.932 s | 204 removed, 0 left |
| inventory | A `0ccf295` | `20261226T131741Z-ed130948` | 12 → 4, 1-minimal: without any one of them it is gone. Whether something shorter would do is not known | 79 | 181.596 s | 164 removed, 0 left |
| inventory | A `0ccf295` | `20261226T131150Z-62eb37d6` | Inconclusive: the budget of 200 was used up. 12 → 4, 1-minimal, and no global minimum claimed | 200 | 333.132 s | 406 removed, 0 left |
| orders | A `f8bc151` | `20261226T221213Z-dd7c11ed` | 14 → 3, the global minimum for this trace: all 70 shorter selections that can happen were replayed. 104/104 forks had all 17 marks | 112 | 316.033 s | 230 removed, 0 left |
| orders | C `b1ebe39` | `20261226T230549Z-d7f1d434` | The captured moment clean 2 times, the failure 2 times. Inconclusive as a diagnosis, by its budget of 4. 4/4 forks had all 17 marks | 4 | 101.872 s | 14 removed, 0 left |
| orders | C `b1ebe39` | `20261226T231155Z-2dbeb6c3` | 14 → 3, the global minimum for this trace: all 70 shorter selections that can happen were replayed. 104/104 forks had all 17 marks | 112 | 332.053 s | 230 removed, 0 left |
| orders | D `952b4a9` | `20261227T003839Z-6b2472a0` | The captured moment clean 2 times, the failure 2 times. Inconclusive as a diagnosis, by its budget of 4. 4/4 forks had all 17 marks | 4 | 107.457 s | 14 removed, 0 left |
| orders | D `952b4a9` | `20261227T004104Z-6ffee2f8` | 14 → 3, the global minimum for this trace: all 70 shorter selections that can happen were replayed. 104/104 forks had all 17 marks | 112 | 353.505 s | 230 removed, 0 left |
| orders | E `f4f513a` | `20261227T104127Z-6984f94a` | The captured moment clean 2 times, the failure 2 times. Inconclusive as a diagnosis, by its budget of 4. 4/4 forks had all 17 marks | 4 | 74.789 s | 19 removed, 0 left |
| orders | E `f4f513a` | `20261227T104242Z-13062090` | 14 → 3, the global minimum for this trace: all 70 shorter selections that can happen were replayed. 104/104 forks had all 17 marks | 112 | 154.557 s | 343 removed, 0 left |
| orders | F `1035462` | `20261227T135627Z-d27ef496` | The captured moment clean 2 times, the failure 2 times. Inconclusive as a diagnosis, by its budget of 4. 4/4 forks had all 17 marks | 4 | 75.852 s | 19 removed, 0 left |
| orders | F `1035462` | `20261227T135743Z-353b888a` | 14 → 3, the global minimum for this trace: all 70 shorter selections that can happen were replayed. 104/104 forks had all 17 marks | 112 | 152.999 s | 343 removed, 0 left |
| orders | G `ff3da42` | `20261227T144542Z-f60a0e5e` | The captured moment clean 2 times, the failure 2 times. Inconclusive as a diagnosis, by its budget of 4. 4/4 forks had all 17 marks | 4 | 74.663 s | 19 removed, 0 left |
| orders | G `ff3da42` | `20261227T144657Z-b08835f0` | 14 → 3, the global minimum for this trace: all 70 shorter selections that can happen were replayed. 104/104 forks had all 17 marks | 112 | 153.230 s | 343 removed, 0 left |
| orders | H `afd0b72` | `20261227T190819Z-f0bedf56` | The captured moment clean 2 times, the failure 2 times. Inconclusive as a diagnosis, by its budget of 4. 4/4 forks had all 17 marks | 4 | 76.218 s | 19 removed, 0 left |
| orders | H `afd0b72` | `20261227T190936Z-05b6e118` | 14 → 3, the global minimum for this trace: all 70 shorter selections that can happen were replayed. 104/104 forks had all 17 marks | 112 | 164.561 s | 343 removed, 0 left |
| orders | I `4de835e` | `20261227T214104Z-39f6dcc8` | The captured moment clean 2 times, the failure 2 times. Inconclusive as a diagnosis, by its budget of 4. 4/4 forks had all 17 marks | 4 | 76.668 s | 19 removed, 0 left |
| orders | I `4de835e` | `20261227T214221Z-f4881733` | 14 → 3, the global minimum for this trace: all 70 shorter selections that can happen were ruled out, each by 2 replays that agreed, and 22/22 tests of repairs, controls and fresh starts were confirmed in the same way. 184/184 forks had all 17 marks | 200 | 210.382 s | 607 removed, 0 left |
| orders | I `4de835e` | `20261227T214553Z-c289b856` | 14 → 3, the global minimum for this trace: all 70 shorter selections that can happen were ruled out, each by 2 replays that agreed, and 22/22 tests of repairs, controls and fresh starts were confirmed in the same way. 184/184 forks had all 17 marks | 200 | 208.213 s | 607 removed, 0 left |
| holds | I `4de835e` | `20261227T214922Z-d3719b25` | 14 → 3, the global minimum for this trace: all 49 shorter selections that can happen were ruled out, each by 2 replays that agreed, and 26/26 tests of repairs, controls and fresh starts were confirmed in the same way. 152/152 forks had all 17 marks | 170 | 199.851 s | 517 removed, 0 left |

| Smoke test | Version | Run | Result | Cleanup |
| - | - | - | - | - |
| node | A `2a8493e` | `20261226T130609Z-d461a94f` | memory, disk, isolation and egress: 18/18 checks passed | 8 removed, 0 left |
| node, from AWS's mirror | A `a64f117` | `20261226T143954Z-f6cf7113` | memory, disk, isolation and egress: 18/18 checks passed | 8 removed, 0 left |
| the PostgreSQL guest | A `f8bc151` | `20261226T215429Z-535a7c03` | memory, disk, isolation and egress: 18/18 checks passed | 8 removed, 0 left |
| the PostgreSQL guest | C `b1ebe39` | `20261226T230353Z-11c9b581` | memory, disk, isolation and egress: 18/18 checks passed | 8 removed, 0 left |
| the PostgreSQL guest | D `952b4a9` | `20261227T003521Z-ee412639` | memory, disk, isolation and egress: 18/18 checks passed | 8 removed, 0 left |
| the PostgreSQL guest | E `f4f513a` | `20261227T103934Z-c3e5cc46` | memory, disk, isolation, egress and network: 35/35 checks passed | 15 removed, 0 left |
| node, from AWS's mirror | E `f4f513a` | `20261227T104829Z-a219b42a` | memory, disk, isolation, egress and network: 35/35 checks passed | 15 removed, 0 left |
| the PostgreSQL guest | F `1035462` | `20261227T134217Z-91c8d703` | memory, disk, isolation, egress and network: 35/35 checks passed | 15 removed, 0 left |
| node, from AWS's mirror | F `1035462` | `20261227T140902Z-b6cb242a` | memory, disk, isolation, egress and network: 35/35 checks passed | 15 removed, 0 left |
| node, from AWS's mirror | G `ff3da42` | `20261227T143351Z-8e0298fc` | memory, disk, isolation, egress and network: 35/35 checks passed | 15 removed, 0 left |
| the PostgreSQL guest | G `ff3da42` | `20261227T144406Z-3b93453a` | memory, disk, isolation, egress and network: 35/35 checks passed | 15 removed, 0 left |
| node, from AWS's mirror | H `afd0b72` | `20261227T190533Z-2e5c89e7` | memory, disk, isolation, egress and network: 35/35 checks passed | 15 removed, 0 left |
| the PostgreSQL guest | H `afd0b72` | `20261227T190639Z-026c151d` | memory, disk, isolation, egress and network: 35/35 checks passed | 15 removed, 0 left |
| the PostgreSQL guest | I `4de835e` | `20261227T213511Z-73c479ed` | memory, disk, isolation, egress and network: 35/35 checks passed | 15 removed, 0 left |
| node, from AWS's mirror | I `4de835e` | `20261227T215328Z-6a5d4556` | memory, disk, isolation, egress and network: 35/35 checks passed | 15 removed, 0 left |

### Forking against starting again

Both comparisons replay the same selections of `payouts` in both arms, with a journal of 1,000,000 entries to warm up on and 2 replays at once.
They differ in what a start costs, so **neither figure may be read as the other**.

| | Every start makes its disk from the image | Both arms copy a disk that was prepared once |
| - | -: | -: |
| Version, run | A `a64f117`, `20261226T144108Z-eea9dd6f` | I `4de835e`, `20261227T215524Z-1731eb51` |
| Replays as the diagnosis had them | 90/90 | 108/108 |
| Median of the fork arm | 67.901 s | 18.392 s |
| Median of the restart arm | 185.993 s | 54.912 s |
| **Median of the ratios of the pairs** | **2.74×** | **2.98×** |
| Ratio of the two medians | 2.74× | 2.99× |
| With the preparing charged in full to each arm | – | 2.60× |
| Pairs in which forking was faster | 5/5 | 6/6 |
| Cleanup | 282 removed, 0 left | 455 removed, 0 left |

Preparing the disk took 25.929 s, and removing it 0.056 s. Both are in the time of neither arm, and charged in full to each in the
line that says so: 2.526 s for a replay by a fork, and 6.557 s by a restart.

All attempts, those without an answer included:

| Benchmark | Version | Configuration | Outcome | Cleanup |
| - | - | - | - | - |
| `20261226T134519Z-3987888b` | A `a64f117` | 20,000 entries, 1 pair, 4 at once, disk made from the image for every start | 18/18 replays matched. One pair, so nothing is compared | 116 removed, 0 left |
| `20261226T134955Z-194f55ec` | A `a64f117` | 0 and 1,000,000 entries, 5 pairs, 4 at once, disk made from the image for every start | Inconclusive: 166/171 replays as the diagnosis had them. No claim about speed | 559 removed, 0 left |
| `20261226T142744Z-62a5c95b` | A `a64f117` | 5 pairs, 2 at once, disk made from the image for every start | Inconclusive before the first sample. No claim about speed | 2 removed, 0 left |
| `20261226T144108Z-eea9dd6f` | A `a64f117` | 1,000,000 entries, 5 pairs, 2 at once, disk made from the image for every start | 90/90 replays matched. Medians 67.901 s and 185.993 s; fork faster in 5/5 pairs | 282 removed, 0 left |
| `20261226T221918Z-4b353f9a` | B `56698dd` | 20,000 entries, 1 pair, 2 at once, disk prepared once, and copied for both arms | 18/18 replays matched. One pair, so nothing is compared | 115 removed, 0 left |
| `20261226T223006Z-07c382ad` | B `56698dd` | 1,000,000 entries, 6 pairs, 2 at once, disk prepared once, and copied for both arms | 108/108 replays matched. Medians 41.299 s and 74.837 s; fork faster in 6/6 pairs | 325 removed, 0 left |
| `20261227T104932Z-6644340f` | E `f4f513a` | 1,000,000 entries, 6 pairs, 2 at once, disk prepared once, and copied for both arms | 108/108 replays matched. Medians 16.525 s and 54.398 s; fork faster in 6/6 pairs | 455 removed, 0 left |
| `20261227T141005Z-de405f1e` | F `1035462` | 1,000,000 entries, 6 pairs, 2 at once, disk prepared once, and copied for both arms | 108/108 replays matched. Medians 16.855 s and 54.155 s; fork faster in 6/6 pairs | 455 removed, 0 left |
| `20261227T143454Z-1b3e6ae8` | G `ff3da42` | 10,000 entries, 1 pair, 2 at once, disk prepared once, and copied for both arms | 18/18 replays matched. One pair, so nothing is compared | 165 removed, 0 left |
| `20261227T144933Z-01b750c8` | G `ff3da42` | 1,000,000 entries, 6 pairs, 2 at once, disk prepared once, and copied for both arms | 108/108 replays matched. Medians 16.692 s and 54.247 s; fork faster in 6/6 pairs | 455 removed, 0 left |
| `20261227T191222Z-6e95671b` | H `afd0b72` | 1,000,000 entries, 6 pairs, 2 at once, disk prepared once, and copied for both arms | 108/108 replays matched. Medians 18.460 s and 54.803 s; fork faster in 6/6 pairs | 455 removed, 0 left |
| `20261227T215524Z-1731eb51` | I `4de835e` | 1,000,000 entries, 6 pairs, 2 at once, disk prepared once, and copied for both arms | 108/108 replays matched. Medians 18.392 s and 54.912 s; fork faster in 6/6 pairs | 455 removed, 0 left |
<!-- /evidence:runs -->

Each run asked the cluster again at its end for what carries its label, and found nothing. For the runs up to `a64f117` this was read back by hand as well. All of it was test resources of these runs.

Checkout's correct fixture reuses the unknown reference. It passed the witness, full recording, ordinary business and fresh-start checks. An apparently correct repair passed the full recording but failed the witness; another passed fresh-start tests but failed the captured state. Deduplicating by amount broke legitimate orders. Inventory's correct fixture checks available units on write; dropping late refreshes passed fresh-start tests but failed the captured state; refusing during refresh introduced a regression.

In every benchmark each answer must match the diagnosis before it, and one failure withholds the comparison. An arm measures all of it: making the machines, warming up, replaying and removing. The first four benchmarks were tried in this order: a pilot, an attempt in which commands of both arms ran into their time limit, one that ended when Docker Hub limited anonymous pulls, and the complete one, with the Docker Official Image from AWS ECR Public. The attempts without an answer were kept and not filtered out. None of this is a universal claim about speed, nor one about production.

The first comparison again, with a smoke report for the same image. The recorded run gave it by a tag, which is no longer taken:

```bash
node src/cli.ts smoke --live --image public.ecr.aws/docker/library/node@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
node src/cli.ts benchmark --provider virtax --image public.ecr.aws/docker/library/node@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 --proof .forklab/live/<run>/smoke.json --workload 1000000 --pairs 5 --parallel 2 --wait 300000 --timeout 180000 --time 3600000
```

## Demo

The [interactive recorded-evidence demo](https://alexandrubala.github.io/RewindLens/) is self-contained and works offline from `docs/index.html`. Its centre is `orders`: an open PostgreSQL transaction in forks of a live machine, by version H. `checkout`, `inventory` and both benchmarks follow, each with the commit that made it. The page can be built again from its public projection with `node scripts/build-demo.ts --page`, and checked with `node scripts/build-demo.ts --check`. The original reports are not included, and the build refuses any whose digest is not that of a report that was read.

Needs Node 22.24.0 or later in the 22 line, and no `npm install`. Nothing leaves your computer.

**1. Find the events the failure needs.**

```bash
node src/cli.ts diagnose --exact --parallel 4
```

It exits with 0 and prints, among other lines:

```text
Full trace   13 events, gave the failure 2 times out of 2
Witness      3 events. No shorter part of this trace gives the failure: all 40 shorter ones that can happen were ruled out, each by 2 replays that agreed
  e03  payment.times-out O-1001
  e06  customer.submits O-1001 customer-a LAMP
  e09  risk.approves O-1001

Fresh start  invalid. e03 cannot happen: nothing was waiting for payment:O-1001

Interventions [fixture]              witness  recorded ordinary clean test
  reuse-unknown-reference            pass     pass     pass     pass      FIXES
  look-again-before-charging         FAIL     pass     pass     FAIL      DOES-NOT-FIX
  one-reference-per-order            FAIL     FAIL     pass     pass      DOES-NOT-FIX
  one-charge-per-customer-and-price  pass     FAIL     FAIL     FAIL      REGRESSION
  Each pass or FAIL is 2 replays that agreed. One that has none is an error, and leaves its repair without a verdict
```

**2. Look at the evidence.** Put the run's directory, which the diagnosis printed, in place of `<run>`:

```bash
node src/cli.ts view .forklab/diagnoses/<run>
```

That writes one HTML file and prints its path. Open it in a browser. What to look at, from the top:

- the **MOCK** banner, and 13 events going down to 3;
- **Play the search**, then leave out `e09` and see the failure go. Tick any other combination: the page shows what its
  replays found, or that nobody tried it;
- **Why the short list holds**: every deletion that was tested, and the same count made again by the page;
- **Which repair holds**: `one-reference-per-order` passes a clean test and fails on the captured state;
- **Evidence and cleanup**: every replay, what was removed, and what was left.

**3. Check the report.** This checks the digests, diagnoses again and compares:

```bash
node src/cli.ts verify .forklab/diagnoses/<run>
```

The other two incidents go through the same engine:

```bash
node src/cli.ts diagnose --incident inventory --parallel 4
```

```bash
node src/cli.ts diagnose --incident payouts --exact --parallel 4
```

Each diagnosis writes three files to `.forklab/diagnoses/<run>/`: `diagnosis.json` with the conclusions and the evidence,
`counterfactuals.md` with every replay as a table, and `events.jsonl` with everything in the order it happened.

`.forklab/` lies beside the program, or where `REWIND_DATA` says. Only you can read what is written there. Nothing in it is ever
removed for you: `node src/cli.ts stored` lists how much there is, and what others on this computer could read of older files.

An option that would do nothing for a command is refused, with the name of the command it belongs to.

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

The tests on a real PostgreSQL need Docker and `npm run guest:build`. Without those they are left out, with a line that says
`SKIP NOT TESTED`. `npm run test:postgres` runs them alone, and fails when it cannot.

### The critical cases on Virtax, simulated

```bash
npm run test:virtax-critical
```

It needs no key and no cluster, and calls none. The SDK is the real one and talks real gRPC, to the vendor's in-memory control plane
on this computer. **That has no machines, no memory and no network.** So these tests show what RewindLens asks for, what it
makes of each answer and what it leaves behind, and never what Virtax does. `npm test` runs them as well.

| Case | Shown here, simulated | Only a cluster can show |
| - | - | - |
| Several forks of one point at once | Each is asked for from that point and a copy of its disk, and gets a machine, a disk and a network of its own. One that fails takes nothing from the others | That a fork goes on with the memory of its source: the smoke test and the diagnoses [recorded above](#recorded-on-real-virtax--26-and-27-december-2026), for the versions named there |
| A wake or a move that fails | The test asks for it by the SDK, as somebody else with the same key could, and the control plane is told to refuse it, to lose the answer or to call it off. Then the run has to go on with the others and remove that machine too | **No real machine was put to sleep, woken or moved, here or in a recorded run.** RewindLens never asks for either, and a test holds it to that |
| No way out | `egress: false` in every request as it goes over the wire, and in what the cluster says of each machine. One of which it says something else is not used | That no packet gets out: the smoke test tries it from inside a machine |
| Cleanup after an error | All that the run made is removed when the run ends, without anybody asking, and nothing of anybody else's | That nothing stays on a real cluster: the cleanups recorded above. A process that is killed cleans up nothing, see [guides/recovery.md](guides/recovery.md) |

One test has all four on one point: five forks at once, one asleep whose wake is refused, one whose move is refused, and one that cannot
be reached in the middle of its work.

The project was first called ForkLab. The data folder `.forklab`, the label `forklab-run` on a cluster and the schema
names of older reports keep that name, so that evidence made earlier stays valid.

## The three incidents

All are **synthetic**, with a planted bug. Their traces are written by hand and are no recordings of real traffic.

**Checkout** (`fixtures/incidents/checkout`). The payment gateway has taken customer A's money, and its answer is late. The
capture is made right there: the checkout is a suspended function in memory, waiting for that answer. Then the wait times
out, which also lifts the guard against paying twice. A tries again, and is charged under a new reference. Meanwhile
others shop, and the gateway's notice comes late, and then once more.

**Inventory** (`fixtures/incidents/inventory`). One console is left. A cache refresh has read that number and is suspended
before it writes it. A buyer takes the console, the refresh puts the old number back, a second buyer takes it again, and
the database writes both.

**Payouts** (`fixtures/incidents/payouts`). A service that pays sellers builds its balances from a journal when it starts:
every entry is read, checked against a chain of SHA-256 hashes and added up. Then one payout is suspended while the bank
checks it, a second is asked for against the same balance, and both are paid. The journal is the **warm-up whose length
can be chosen**, 20,000 entries unless told otherwise. It is work and no waiting, and nobody gets the right hash and
balances without doing it. The oracle works both out a second time, outside the machine.

What the repairs show, written in advance as fixtures:

| Repair | What a usual test would say | What the captured state says |
| - | - | - |
| Checkout: one reference per order | Passes a clean test | Fails. The money was taken under the old reference |
| Checkout: look again before charging | Passes on the recording | Fails on the witness. It worked only because a notice happened to come in time |
| Checkout: never the same amount twice | The double charge is gone | A second, genuine order is refused |
| Inventory: drop a late refresh | Passes a clean test | Fails. The refresh that is under way goes on in the old code |
| Payouts: hold the money on request | Passes a clean test | Fails. The payout that is already waiting was never held |

## How a diagnosis goes

1. **Warm up** the application with ordinary events, and check that it is in the middle of something: money taken, an
   answer outstanding, a function suspended.
2. **Capture** it running, before the first event of the incident. One fork is made at once and then left alone.
3. **Confirm.** The captured state alone has to be clean. The full trace has to give the declared failure twice, with
   equal observations. If not, there is no search.
4. **Reduce** by delta debugging (ddmin). A group of events is tried together with what it depends on, and left out
   together with what depends on it, so nothing impossible is replayed. Answers are remembered.
5. **Recheck** the witness and every deletion from it, until each has two agreeing replays.
6. **Exact**, on request: every shorter admissible trace, shortest first, and each of them by two agreeing replays as well.
7. **Fresh start:** the witness and the whole recording on an application that was never warmed up.
8. **Repairs**, applied to the captured process without a restart. Each is judged on the witness, on the recording, on
   ordinary business such as a second genuine order, and on a clean test. Three of the four first run without a repair: the
   witness, ordinary business and the clean test. No repair is judged unless those fail and pass where they should. The
   fourth needs no such control: that the recording fails without a repair is what step 3 has confirmed.

   With `--exact`, steps 7 and 8 are confirmed like a claim of the search: two replays of each, on branches of their own, that
   agree on the result, the checks that failed, what was left out and what was observed. A repair with one that does not agree,
   fails or is missing has no verdict, whatever its other tests showed. Without `--exact` each is one replay.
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
  shorter admissible part was ruled out by at least two replays, each on a fork of its own, that agreed on the result and on
  what was observed. The report has the count for each length. When one of them gave no such answer, because its replays
  disagreed, one of them failed or the budget ended between the two, it is named, nothing is claimed about shorter traces,
  and the outcome is `inconclusive` with exit code 3. What does hold, such as `1-minimal`, is still said.
- **`reproduces`**: it gives the failure, and nothing more was shown. That is what a budget, a time limit, Ctrl-C or a
  failing cluster leave behind, and the outcome is then `inconclusive`.

And what no claim covers:

- **Only parts of this trace, in this order**, from this state, with this seed. Not reorderings, and not events nobody
  recorded.
- **There can be other witnesses.** The inventory trace has two commits, and either one will do.
- **Agreement is no probability.** Two equal replays show that no disagreement was seen in two. A trace that fails once in a
  thousand times would most likely pass for clean. `--confirmations` asks for up to five, which finds more and proves no more.
  Replays that no claim rests on, such as a step of the reduction that led nowhere, are made once.
- **Reports from before that say less.** Up to version 6, and so in every live diagnosis above that is not of version 7 (I), one replay was enough for a
  shorter trace and for each test of a repair, and one that fails now and then could have passed for clean. Such a report has no `confidence` in its
  settings. `verify` repeats it by the rules it was made with, and comes to its digest.
- **It rests on the declared dependencies.** One that is missing shows up as `invalid`. One too many hides traces that
  could have happened.
- **Needed is not guilty.** The customer's second click is needed for the double charge, and is not the bug.

## The evidence

`diagnosis.json` has two parts. `body` holds the conclusions, and its `digest` is the same for the same code, trace and
settings on the same provider, at any `--parallel`. That includes a search that its `--budget` ended: replays are paid for
in the order of the trace, for four questions at a time, however many run at once. So a search with less at once may leave
some of its budget unused, and none ever makes more replays than it was given. It does not include a diagnosis that `--time`
ended, since how far that gets depends on the computer. `--time` is one limit for all of it, the search, the fresh starts and
the repairs, and it holds for every single call to a cluster too: what is under way then is ended, not waited for. `evidence` holds what differs each time. For every replay: the events
left out, the result, the invariants broken, the seed, the branch's machine and disk, the instance id of the process, a
digest of what was observed, the measured times of fork, replay and removal, and what the removal left.

`verify` first counts the claim again from the replays in the report, by their results, observations and forks, and not by what
its summary says. Of a strict report it makes the verdict on every repair again in the same way. That runs nothing, so it holds for a report from a cluster too: a claim that does not follow is `DIFFERENT`.
Then it runs a MOCK diagnosis again. An equal digest is `Reproduced`. When one of the two runs was cut short by the time, by
Ctrl-C or by a replay without an answer, and nothing that both of them say is at odds, it is `NOT COMPARABLE`, with exit code
3: neither a confirmation nor a difference. The same goes for a report from before budgets were charged like this, when its
budget ran out at another place than it does now. Anything else is `DIFFERENT`, with exit code 5.

The **instance id** is drawn when the application starts. A fork of memory still has it. So on Virtax every branch has to
show the source's id, the source's process id and the captured state before its replay counts. On MOCK the ids have to
differ, and the report says that forks were rebuilt.

## The evidence viewer

`viewer/index.html` is one file with no dependencies. Two ways to use it:

- `node src/cli.ts view <diagnosis> [<benchmark>]` writes a copy with the reports in it, to `.forklab/views/`. The copy
  can be handed on as it is. It holds the whole report, so read a report from a cluster before you share it.
- Open `viewer/index.html` itself, and choose or drop a `diagnosis.json`, a `benchmark.json`, or both.

What it does and does not do:

- **It has no network access.** Its content security policy forbids every request and allows exactly the style and the two
  scripts in the file, by their SHA-256. Reports stay on your computer.
- **It says first where a report comes from:** `MOCK`, `NOT LIVE` for simulated machines, or `LIVE`. That is what the
  file says, and nothing signs it.
- **It checks.** It works out both digests again and shows a changed file as changed. It refuses files that do not have
  the schema and reports that contradict themselves, such as MOCK that claims to be live or a global minimum without its
  proof. It counts deletions and shorter traces again from the replays in the file.
- **Every number comes from the file.** The page has none of its own, and says nothing about combinations nobody replayed.
- **Text stays text.** Whatever a report says is put in as text and never as markup, and characters that hide or reverse
  text are written out.
- It works by keyboard, on a phone, in light and dark, and stands still for those who ask for less motion.

After a change to `viewer/index.html`, `npm run viewer:seal` renews the digests in its policy. A test fails without that.

## The benchmark

The question: is it quicker to fork a warm program for every replay, or to start again and warm up each time?

```bash
node src/cli.ts benchmark --workload 0,200000 --pairs 5
```

**On MOCK this compares nothing, and says so.** A MOCK fork is a new process that is warmed up again, so both arms do the
same work. Such a run checks the benchmark itself. Its times are in the report, marked MOCK, and are not repeated here.

| | Fork | Restart |
| - | - | - |
| Once per sample | Start a machine, warm it up, capture it | Nothing |
| For every selection | Fork the point, replay, remove | Start a new machine, warm it up to the same state, replay, remove |

**What makes it fair**

- **Same questions.** A diagnosis runs first and is not timed as part of either arm. It fixes the selections: no event,
  the full trace, every step of the reduction, and every deletion from the witness. Both arms then answer all of them, with
  the same trace, seed, warm-up, image and number of branches at once.
- **Same judge, and the same answers.** Every replay of both arms has to give the verdict and the observation of the
  diagnosis. One that does not makes the benchmark inconclusive, and no figure is stated for that pair.
- **Everything counts.** A sample runs from nothing to every selection answered and everything removed, by the clock on
  the wall. The source machine, the capture and the cleanup are in it.
- **Pairs take turns** in going first, and every length of the warm-up comes up once in each round.
- **Raw values are kept:** every sample with every stage (`start`, `warmUp`, `capture`, `fork`, `replay`, `release`,
  `cleanup`), and on a cluster the operations inside them.
- **A median takes 5 values and a p95 takes 20.** Below that there is none. The default of 5 pairs gives a median of the
  totals and no p95.
- **The arms are compared only** on a live cluster with an accepted smoke proof, in a complete benchmark of 5 pairs or more.
- **It is bounded** by `--pairs`, `--parallel` and `--time`, which is 10 minutes in all unless you say otherwise. The pair that
  is under way then may be finished, for up to a minute more. Removing things has a time of its own.

The report goes to `.forklab/benchmarks/<run>/benchmark.json`. `verify` checks its digests and works every figure out again
from the raw samples. `view` shows it, alone or beside a diagnosis.

**What to know before reading a result**

- **It can go against forks.** With a short warm-up a restart may well win. That is why the length is varied, and where it
  turns is a result, whichever side it is on.
- **The restart arm could be tuned.** Each of its machines gets its disk from the image anew, and is started by one more
  command than a fork. Whoever keeps a warmed disk or a pool of machines would do better than this arm. The mode below
  takes the first of these away.
- **It holds for this work,** one trace of 10 events with 9 selections, on that host and that build. It is no promise for
  others.
- **A real incident has no warm-up that could be repeated.** There the second arm does not exist, and no benchmark of
  speed shows that.

### On a prepared disk

`--boot pristine` makes one disk from the image, once, and gives **both** arms copies of it: the source of the fork arm and
every machine of the restart arm. So a restart is a copy, a boot and a warm-up, and no longer the making of a disk. Preparing
the disk and removing it are timed apart, and shown once more charged in full to each arm. The report also says what each arm
keeps while it replays. The fork arm has a source machine standing by, and the restart arm has nothing.

```bash
node src/cli.ts benchmark --boot pristine --workload 20000 --pairs 5
```

> **The figures of this mode are in [the second column above](#forking-against-starting-again).** They were made by an earlier
> version of the code. MOCK has no disks, and says so.

It has a report of its own kind, which `verify` works out again. What it needs, the commands for a cluster and its limits are in
[guides/prepared-disk-benchmark.md](guides/prepared-disk-benchmark.md).

## An HTTP service on a real PostgreSQL

The three applications above are functions on a scheduler of this project, with their database played in the same process.
The fourth incident, **orders**, is an ordinary HTTP service with two connections to a **real PostgreSQL 17 server** in the
same machine. The shop, its bug and its trace are **synthetic**, and its requests stop at a gate that was put into its source for
this. PostgreSQL, its transactions, its locks and the HTTP requests are real.

Two vases are delivered. One is sold. Then an order reads, inside its transaction, that one is left, and is held there: the
request is unanswered, the transaction is open, the number is read and nothing is written. The capture is made at that
point. Another customer buys the last vase, the held order goes on and writes back what it had worked out, and three
vases are sold.

> **What follows is what local containers of the same machine image show.** PostgreSQL is real there, and no memory is captured:
> every branch is a new container led to the same state. The report says so, and calls itself not live. On Virtax, with
> memory captured, [version 7 and versions before it](guides/postgres-guest.md) came to the same three events and the same verdicts, the last time as `4de835e`
> on 27 December 2026.

```bash
npm run demo:postgres
```

It needs Docker, builds the image, and leaves 14 events with 3: another order is placed, it goes through, and the held one goes on. All
70 shorter traces that can happen were replayed. The late delivery, the price change, the order that was sent twice and
the customer who was told "sold out" have nothing to do with it.

| Repair | What a usual test would say | What the captured state says |
| - | - | - |
| Take the units off with one guarded `UPDATE`, or drop the order | Passes | **Passes.** The held order is told that the vase is gone, and keeps no half of its two lines |
| Read with `SELECT … FOR UPDATE` | Passes a clean test | Fails. The held order has read already, without a lock |
| `REPEATABLE READ` | Passes a clean test: PostgreSQL refuses the second write | Fails. The open transaction keeps the level it began with |
| Guarded `UPDATE`, and leave out a line that gets none | No vase is sold twice, but an empty order is confirmed | An order is confirmed without half of what was asked for |

On a database started anew the failure cannot even be asked for: the event that writes the old number finds nobody waiting.
Without it, everything is clean. That is what is lost with a restart, and why the moment itself is worth capturing.

Whether a branch is that moment is not taken on trust. PostgreSQL is asked for the process ids, start times, connections and
the open transaction of the source, 17 marks in all, and a fork of memory that lacks one makes the diagnosis inconclusive.
The invariants are SQL, asked by a role that can write nothing over a connection of its own.

### A race between two commits

The fifth incident, **holds**, is a second shop on the same adapter. Its bug is modelled on one that others found:
[WooCommerce issue 70974](https://github.com/woocommerce/woocommerce/issues/70974), where a stock hold stops counting once an order is
"processing", a little before its units leave the stock. Here no number is read too early and no transaction is open. Each step is locked,
right and committed, and the fault is between two of them.

```bash
node src/cli.ts diagnose --incident holds --provider container --exact --parallel 4
```

14 events become 3, and each of the 49 shorter traces that can happen is ruled out twice. Two of five repairs hold. *Wait a little longer* does not, since a
gate stays shut for as long as it takes. *Take the units off at the checkout* passes a clean test and fails for the order that is under way.

On real Virtax, with memory captured, version 7 came to [the same three events and the same five verdicts](guides/postgres-guest.md).

**It is a model, and says nothing about WooCommerce.** Whether WooCommerce itself does what is modelled was checked apart from it, without RewindLens: with the official 11.3.0
in local containers and a gate at either side of the status, the second customer got the last unit in 6 of 6 rounds, and in 0 of 6 with the
gate a step earlier. [guides/woocommerce-70974.md](guides/woocommerce-70974.md) has both, and what neither shows. **The model has run on Virtax. WooCommerce has not.**

- [guides/adapters.md](guides/adapters.md): how to connect **your own HTTP service on PostgreSQL**. It takes a configuration, gates
  where work can come between, and no change to the engine. It says too what it cannot do.
- [guides/postgres-guest.md](guides/postgres-guest.md): the machine image, and how to show all this on a Virtax cluster.

## A trace of your own

Like `fixtures/incidents/checkout/trace.json`, for one of the applications:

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

Say `"synthetic": true` in it only if every name and number in it is made up. Without that, the report calls it *not declared
synthetic*, and `publish` takes a review of the very text. A part of an incident's own trace needs no such word, and
is all that a [cluster](#5-a-diagnosis-on-microvms) takes.

`deps` names earlier events that this one cannot happen without. The `seed` decides who goes first when one event wakes
several suspended tasks. Another application needs a module in `src/incidents/`, with its warm-up, its invariants and its
rehearsals, and for an HTTP service on PostgreSQL [a configuration](guides/adapters.md#http-on-postgresql). The engine stays as
it is.

## Run it on a Virtax server

In this order. The **smoke test** shows on your cluster that a fork carries on with the memory and the disk of a running
machine. Only its evidence opens the rest: a
**diagnosis** on microVMs, the **benchmark**, and the earlier **experiment** with repairs.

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
that cannot start makes the smoke test fail with the cluster's own reason. On a replacement Xeon E5 host with 46 physical
address bits, the live smoke tests and the diagnoses above passed. The original 36-bit host was not used for these results.

### 2. Install RewindLens there

Run it on the server itself, or anywhere that reaches the cluster's API with TLS. Copy this repository there, then in its folder, with Node 22.24.0 or later:

```bash
npm ci --omit=dev
```

### 3. Give it the cluster

| Variable | Value |
| - | - |
| `VIRTAX_API` | `https://` and a name, if the API is behind an ingress: no port, no path. Or the server's address, bare, with the next variable |
| `VIRTAX_PLAINTEXT` | For a bare address only, which the SDK reaches on port 7400 **without encryption, the key included**. `loopback`: the address is this computer's own, as on the server itself or at the near end of an SSH tunnel. `private`: it is in a private network, and everybody who can listen there may have the key |
| `VIRTAX_API_KEY` | An API key. `virtax-install` leaves one in `.virtax-state/api-key`, in the folder it was run from. Better one that was made for this alone and that ends soon: see [SECURITY.md](SECURITY.md#the-key-of-a-cluster) |

Read the key from its file, so that it is not in the shell's history:

```bash
export VIRTAX_API=<server address> VIRTAX_PLAINTEXT=loopback
```

```bash
export VIRTAX_API_KEY="$(cat <install folder>/.virtax-state/api-key)"
```

Without `https://` and without `VIRTAX_PLAINTEXT` nothing is sent. With it, a line that begins with `NOT ENCRYPTED` says so
each time, a report says it under `run.live.transport`, and plain text goes to no address that the exception does not cover,
also not when a control node names another one as its leader.

RewindLens reads these variables and nothing else: no file, no default, no `vx` session. It never writes or prints the
key, and takes it out of any message that repeats it. Evidence holds the address only as a SHA-256, but **an error message
from the cluster may name an address**, so read the evidence of a failed run before you share it.

### 4. Smoke test

```bash
node src/cli.ts smoke --live
```

It makes five machines on four networks, and removes them. In order, it:

1. boots a Node 22 image with egress off. The machine's own command is an HTTP service with a counter in a variable and a
   random id drawn when the process starts. It writes no file.
2. sees the counter at 0, raises it to 7, and writes a marker file to disk;
3. captures the running machine, copies the frozen boot disk twice, and starts two forks, each with egress off;
4. asks each fork first of all for its counter, process id, random id and marker. A fork that booted afresh has another id;
5. changes the counter and the marker in fork A only, then checks that the source and fork B are as they were;
6. starts a neighbour on the source's own network and a stranger with the label of another run, and has all five try to reach
   each other;
7. removes everything that carries its two labels, also after a failure or Ctrl-C.

It exits with 0 if everything was shown, 1 if a check failed, 3 if it ended early or could not tell, and 4 if something could not be removed.
Evidence goes to `.forklab/live/<run>/smoke.json`, with every event beside it in `events.jsonl`.

### 5. A diagnosis on microVMs

```bash
node src/cli.ts diagnose --provider virtax --proof .forklab/live/<run>/smoke.json
```

It needs room for the source, one fork that is left alone, and as many more as `--parallel` says, 4 at most. Every replay
forks and removes one machine. Without `--exact` that is a few dozen in all.

Each machine that boots is asked for with 1 processor and 1 GiB of memory, or what `--cpus` and `--memory` say, and a fork has the
size of its source. The report names the size and the most machines at once. A run never has more than that: one more waits until
another is gone, for as long as `--wait` allows. Before anything is made, the workers are asked what they have. A run is refused
where not even one machine would fit, and warned with `TIGHT` where not all would, or where their disks could fill the pool.

**That is no quota.** The cluster offers no call that reserves room, so the figures are those of one moment, other users and other
runs of yours are not counted, and the cluster decides in the end. By the vendor's documents a fork can take up to twice its memory
on its worker. The limits on a run itself are `--time`, `--budget` for replays, and `--timeout` for one command.

The proof has to be whole, live, passed in every check with nothing left behind, and made within the last 24 hours, through
the same `VIRTAX_API`, on the same cluster build, with the same image, SDK and capture code. All of that is checked before
anything is made. The capture code has changed since the recorded runs, so a proof made with an earlier commit is refused.

The proof also names what its image stood for, and no machine boots from anything else. Where the cluster does not say what a
tag stands for, as in the recorded runs, only an image given by its digest is taken, as `<image>@sha256:…`.

**A snapshot holds everything that is in its machine:** all memory with whatever keys and data the application has at that
moment, every disk, and the arguments and environment of every process. Every fork has all of it too. It cannot be cleaned
afterwards, and cleaning the application before the capture would change the moment that is to be captured. So what must not be
in it is refused before anything is sent:

- **Only what was read here gets in.** A cluster is given the applications, events, repairs, files and commands of this repository, each held
  to the digest that it was read with, in [`src/live/approved.ts`](src/live/approved.ts). A trace of your own can be some of an
  incident's own events. One with other events is refused, also when it says `"synthetic": true`, since a name or a password without a form is
  found by no search. **No option changes that:** `--own-data`, which was a word for it in earlier versions, is refused. With mock and
  `--provider container` your own data runs as before, on your own computer.
- **The same holds for an image.** Two are known here, each by its digest and its place: the official Node image that is used unless you
  give another, and [the PostgreSQL image](guides/postgres-guest.md) that this project made and published. Any other is refused, also the same
  one under a tag or from another registry, and `--own-image` does not change that. The smoke test decides on it as well, **before it calls
  the cluster**. What is in an image that you have as a file: `node src/cli.ts scan-image <archive>` looks through every layer, here and offline.
  It lets nothing in.
- **It is asked for each thing, and not only at the start.** The code that starts a machine, runs a command or writes a file asks the same list each time,
  and without that list it does not work on a cluster at all.
- **What looks like a secret is refused in any case:** private keys, tokens with a known form, addresses with a password in
  them, the key of the cluster itself, files such as `.env`, `.aws/credentials` or `id_rsa`, and values under names like
  `password` or `apiKey`. Such names are looked for in data, in `.env`, YAML, INI and JSON texts, in the words of a command, and in
  the files and texts inside of these. In code, a value that is written out counts, and a declaration does not. The refusal
  says where and of what kind, and does not repeat the value. Where there has to be something, write `[redacted]`.
- **What looks as if it were about a person is refused,** whatever the trace says of itself: an e-mail address, a phone
  number, an account, a card or a personal number. It knows these forms and no names.
- **A machine is asked which variables are in it,** before its application starts and around each capture, and held against what it was asked for. One
  that nobody asked for is named without its value, and the machine is not used. Three of the vendor's own are taken,
  [each by its one value in its one place](SECURITY.md#what-is-not-protected).
- **Each run says what it captures,** on the screen and as the event `capture.inventory`: what the machines are given, by size
  and SHA-256, whose image it is, and what was not looked into.

**The search is no scan of everything,** which is why the list decides and not the search. A password goes unnoticed that has no known form and no telling name right beside it, as in
`setPassword("…")` or `curl -u name:…`, and so does what is packed, encoded or encrypted. Of an image only what it sets for its environment and its command is looked at, which the cluster says once it
has fetched it: with a secret there, no machine starts, but the cluster has the image already. The memory of a machine is not
searched, and nor is what the application draws or loads while it runs. See [what to put on a cluster](SECURITY.md#what-to-put-on-a-cluster).

**A machine is looked at again before and after each capture and each command.** If its egress was opened meanwhile, or somebody
put another machine on its network, plugged something in or led a port to it, the run uses nothing more of it. Whether a machine
reaches services of its own host is not shown by this: a line with `NOT SHOWN` says so before each run.

**The log leaves out what your application says.** `events.jsonl` and `--json` have what RewindLens did, and of the application's own
words only how many characters there were. `--raw-log` keeps them too, in a file of its own that no command shows or publishes. The
report is evidence and stays whole, and is as private as before.

### 6. The benchmark on microVMs

```bash
node src/cli.ts benchmark --provider virtax --proof .forklab/live/<run>/smoke.json --workload 0,20000,200000,1000000 --pairs 5 --time 3600000
```

It takes the same proof. Each pair makes about twenty machines per length of the warm-up, one after another unless
`--parallel` says more, and removes them. Try `--workload 20000 --pairs 1` first to see how long one pair takes on that
host. If the time runs out, the report is inconclusive and keeps what was measured.

### 7. The earlier experiment on microVMs

```bash
node src/cli.ts run --provider virtax --proof .forklab/live/<run>/smoke.json
```

It takes the same proof.

### 8. Check that nothing is left

Everything RewindLens makes carries the label `forklab-run=<run>`, printed before the first machine is made. Cleanup removes
only what carries the label of its own run. Then it asks the cluster for each thing by its id, and only "no such machine" and the
like counts as gone: not that a list lacks it, and not that its removal was answered. Whatever is still there, could not be asked
for, or never had an answer is reported as left, with exit code 4, whatever the run found out besides. It runs after
Ctrl-C, after `kill`, and when the terminal or the SSH connection goes away. If RewindLens itself was killed with `kill -9`,
or the computer went down, its journal knows what it had asked for:

```bash
node src/cli.ts recover
```

```bash
node src/cli.ts recover <run>
```

The first lists the runs of this computer that ended without seeing everything removed, and asks no cluster. The second shows
what is still there of one, and removes nothing. It ends with the command that removes exactly that. A run of another computer
is recovered on that computer. See [SECURITY.md](SECURITY.md#what-a-killed-run-leaves), and [the guide](guides/recovery.md) for what comes
late, a second copy of the journals, and a reaper that does this without you, if you tell it to. What runs of other computers left is only
listed:

```bash
node src/cli.ts leftovers --provider virtax
```

It lists what carries the label of any run, those that are still going included, and removes nothing. Exit code 4 says that
there is something, and [it can be asked regularly](#looking-for-leftovers-regularly). Without `--provider` it lists the containers on this computer. The same with the vendor's own command:

```bash
vx machine list --label forklab-run=<run>
```

```bash
vx disk list --label forklab-run=<run>
```

```bash
vx network list --label forklab-run=<run>
```

The disk of a benchmark with `--boot pristine` has the label `forklab-run=<run>-pristine`.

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

### Looking for leftovers regularly

Nothing watches a cluster by itself. RewindLens installs no timer, and no part of it removes anything because of its age or its
label. These two commands only look, so they can be run as often as you like:

```bash
node src/cli.ts leftovers --provider virtax
```

```bash
node src/cli.ts recover
```

| Exit code | `leftovers --provider virtax` | `recover` |
| - | - | - |
| 0 | The cluster answered, and nothing there carries the label of a run | Every run of this computer has seen its things gone |
| 4 | There is something. A run that is going on has some too. `OVERDUE` stands beside what no run should need any more | A run ended with something open, or may still be going |
| Any other | It could not look. That says nothing about the cluster, so it is no 0 | It could not look |

To have it done by cron, install it yourself, on the computer that runs RewindLens and as the user who does. Put the settings into a
file that only that user can read, and not into the crontab, which others may see:

```text
VIRTAX_API=https://<name>
VIRTAX_API_KEY=<a key of its own, with an end>
```

Then add these lines with `crontab -e`, with your own paths. cron mails what they print, and they print only when the exit code
is not 0:

```text
17 * * * *  cd <path>/ForkLab && set -a && . <path>/virtax.env && set +a && { out=$(<path>/node src/cli.ts leftovers --provider virtax 2>&1) || echo "$out"; }
27 * * * *  cd <path>/ForkLab && { out=$(<path>/node src/cli.ts recover 2>&1) || echo "$out"; }
```

`reconcile` compares both sides: all journals of this computer with all that is on the cluster. It says what is in use, what a run
left, what came late, what is overdue and what is in no journal here, and since when this computer has seen it. It removes nothing, and
looks again for as long as you leave the terminal open:

```bash
node src/cli.ts reconcile --every 300
```

**To have it removed as well, there is `reap --remove`,** and nothing else belongs into a timer. It takes only what the whole journal of a run of this very
computer knows, once the process of that run is shown to be gone, and leaves the rest for somebody. Without `--remove` it says what
would go. [guides/recovery.md](guides/recovery.md) has what it asks for before each removal, and examples for systemd, cron and launchd.
Do not put `recover --confirm` or a `vx ... remove` there: a label and a date do not show that nobody uses a machine any more.

When a computer goes away for good, hand its runs over first, and have [a second copy of its journals](guides/recovery.md#a-second-copy-of-the-journals):
[SECURITY.md](SECURITY.md#what-a-killed-run-leaves) says how, and what cannot be done afterwards.

### What the evidence means

`smoke.json` keeps apart three things that are easily taken for one:

| Field | Says | Does not say |
| - | - | - |
| `client` | What this side was set up with | That any cluster exists. The SDK's `connect` succeeds with nothing at the other end |
| `cluster` | A cluster answered, with this build. The vendor's test fake is recognised and never `live` | That it can run or fork a machine |
| `proofs.memory` | `passed`: both forks carried on in the same process with the counter at 7. `failed`: a check says otherwise. `not-reached`: it was not shown either way | Anything about disks, isolation, egress or the network between machines, which have their own entries |

- **`passed` is worked out from the checks**, all of which have to be there. A missing one counts as not shown.
- **Timings are measured**, one sample each, by the clock of the machine RewindLens runs on, the way to the cluster
  included. They are no benchmark.
- **The disk proof** is apart from that of the memory, and the page cache comes along with the memory. So a marker counts only
  when the cache was dropped and the machine's kernel then counted bytes that it fetched from storage to read it. Otherwise
  the disk is `inconclusive`, as is the isolation of disks, and so is the whole test, with exit code 3. It vouches for no run
  then, though `proofs.memory` may have passed. What was fetched came through the machine's block device. Where the cluster
  itself had it, on a worker or in its pool, cannot be seen from there.
- **The egress proof** is what the cluster says of each machine's network, plus three attempts from each fork: to connect to
  one address outside over IPv4 and to one over IPv6, and to have a name looked up. A failed attempt is weak evidence: it also
  fails on a server with no internet, or in a machine with no IPv6.
- **The network proof** has a control. Each machine runs a service that says who it is and does nothing else. The neighbour has
  to reach the source's, before and after the others are refused, or their failure shows nothing. The forks and the stranger
  have to reach nobody but themselves. It tries one TCP port of these five machines, and no address of the cluster or its hosts.
- **Evidence of the earlier kind,** `forklab.smoke/1`, has no network proof: all of a run's machines were on one network then,
  where they reach each other. It says whether the page cache was dropped, and not what was fetched after that. It stays valid
  for what it says, and vouches for no new run.
- **The earlier experiment does not prove memory.** Its shop keeps its state in files. Its report names the smoke test
  that did. A diagnosis does check it, branch by branch, by the instance id.
- **The digest is no signature.** It finds a changed file. Whoever can write the file can also make one up. `attest` signs it with a
  key of yours, and with `--trust` a run believes only that key: see [SECURITY.md](SECURITY.md#who-made-the-evidence).

## Several tenants

`node src/cli.ts service` does the jobs of several tenants, each with tokens, limits and credits of its own. It is the part of a hosted
service that can be tried on one computer: it runs the incidents above on MOCK, has no address, and refuses every cluster, since
nothing there can be shown to keep tenants apart. How it is built, what it holds against and what is missing is in
[guides/several-tenants.md](guides/several-tenants.md). **It is not fit to be offered to anybody,** and says so itself.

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
src/cli.ts                         diagnose, reproduce, benchmark, run, verify, view, publish, smoke, attest, keygen, leftovers, recover, reconcile, reap, scan-image, service, stored
src/core/options.ts                which command takes which option
src/core/private-files.ts          where reports lie, for nobody else to read
src/core/database.ts               a small store for one computer, and leases with a number that only goes up
src/core/signing.ts                keys and signatures (Ed25519)
src/core/deadline.ts               one time limit for a whole run, by a clock that nobody can set back
src/causal/trace.ts                traces, and which parts of one can happen
src/causal/search.ts               the search and its claims, knows no application and no machine
src/causal/diagnosis.ts            one diagnosis: capture, replays, fresh start, repairs, isolation
src/causal/lab.ts                  the interface: start, capture, fork, send, release, cleanup
src/causal/adapter.ts              the interface to a kind of application: how it is run and spoken to in a machine
src/causal/reproduction.ts         a diagnosis cut short after its first two questions
src/causal/report.ts               digests, summary, table of replays
src/adapters/http-postgres/        the adapter for an HTTP application on PostgreSQL, and its configuration
src/evidence/                      what may be published of a diagnosis, and which words are known to be made up
src/core/read-file.ts              reads files that somebody else wrote: no links, no more than expected
src/benchmark/benchmark.ts         both arms, in pairs, against the answers of a diagnosis
src/benchmark/summary.ts           which samples count, distributions, and when the arms may be compared
src/benchmark/report.ts            digests, summary, and the figures worked out again
src/benchmark/prepared*.ts         the same on copies of one prepared disk: its report, its figures and what each arm keeps
src/viewer/viewer.ts               puts reports into the viewer, and seals it
viewer/index.html                  the evidence viewer, one file
src/incidents/                     the five incidents: warm-up, invariants, repairs, rehearsals
src/providers/mock/rebuilt-lab.ts  forks rebuilt by replay, whatever runs them
src/providers/mock/mock-lab.ts     MOCK for diagnoses, as local processes
src/providers/container/           the machine image in local containers
src/providers/virtax/virtax-lab.ts microVMs for diagnoses, validated on a real cluster
src/providers/virtax/pristine-disk.ts  one disk from the image, and labs whose machines boot copies of it
fixtures/rewind/                   what runs inside a machine: the application's host and scheduler, and the replayer
fixtures/http-postgres/            the same for HTTP on PostgreSQL: the agent, and the gate given to applications
fixtures/incidents/                the five applications and their traces
guest/postgres/                    the machine image with PostgreSQL
SECURITY.md                        what is kept apart, what is not, and how to report a hole
src/experiment/run.ts              the experiment, knows no provider and no shop
src/experiment/verdict.ts          verdicts, pure functions
src/experiment/events.ts           event types and the JSON lines stream
src/experiment/report.ts           report, digest, summary
src/experiment/event-view.ts       what each event may show, field by field, and raw-log.ts for whoever wants all of it
src/subjects/checkout.ts           the incident and the oracle
src/service/                       several tenants on one computer: broker, store, limits, worker, and why no cluster is shared
src/providers/provider.ts          the interface: provision, capture, fork, write, exec, evidence, cleanup
src/providers/mock/                MOCK
src/providers/virtax/virtax-run.ts       one run's machines, disks, points and network, and their removal
src/providers/virtax/virtax-provider.ts  the provider on top of it
src/providers/virtax/calls.ts            a deadline for every call, what may be asked again, and what is known after no answer
src/providers/virtax/transport.ts        the one place that reaches into the SDK: deadlines, addresses, how much an answer may hold
src/providers/virtax/journal.ts          what a run is about to make, written down before it asks
src/providers/virtax/recovery.ts, sweep.ts  what a killed run left, its removal, and the look at each thing that it is gone
src/providers/virtax/reconcile.ts, handover.ts  all journals against all that is there, and a run that changes computers
src/providers/virtax/reaper.ts           removes what killed runs left, once it is told to, by their journals alone
src/providers/virtax/copies.ts           the second copy of every journal, and what holds the two against each other
src/providers/virtax/as-asked.ts, inside.ts  whether a machine has what was asked for and nothing more, by the cluster and by itself
src/providers/virtax/approval.ts         who is asked before anything gets into a machine
src/providers/virtax/cut-off.ts          whether a machine is still as closed as it was started
src/providers/virtax/capacity.ts         the size of machines, how many at once, and whether they fit
src/providers/virtax/guest-exec.ts, guest-files.ts  commands and files in a machine, within limits
src/providers/virtax/storage.ts, storage-summary.ts  what the cluster says of disks and points, and what it does not
src/providers/virtax/disk-contents.ts    what a prepared disk holds, read by a machine of its own
src/live/capture-policy.ts               what may get into a snapshot, and the list of it
src/live/approved.ts               all that may get into a machine of a cluster, by the digests of what was read
src/live/images.ts                 the images that are known by their digest
src/live/image-scan.ts             looks through every layer of an image that is a file here
src/live/smoke.ts                  the live smoke test and its checks
src/live/proof.ts                  what may vouch for a checkout run on Virtax
src/live/attested.ts, used-proofs.ts  who vouches for it, for whom and until when, and whether it was used before
src/live/connection.ts             connects, and tells a cluster from the vendor's fake
fixtures/checkout/                 the broken shop, its state and the protected harness
fixtures/smoke/                    the counter service and the probe that run inside machines
candidates/                        repairs
```

### Decisions

- **The search is a pure module.** It asks one question, "what do these events give?", and is tested against brute force on
  random traces with dependencies, events that hide the failure, and several causes.
- **The viewer trusts nothing.** It has its own digests, schema and count, so an error in the engine's summary shows up as
  a difference, and a file from somebody else can at worst be refused.
- **Unfinished work is really unfinished.** Applications wait in suspended functions, which exist in memory only. The host
  inside the machine is the scheduler: one event at a time, no timers, no files, ties broken by the seed.
- **Repairs meet the state as it is.** New code gets the old data, and work that is suspended goes on in the old code.
- **The code behind the smoke proof is changed only for a reason,** since every earlier proof lapses with it. Removing one
  branch early is a file of its own beside it.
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
- **Nor to each other.** Machines on one Virtax network always reach each other, whatever their egress rules. So each machine
  gets a network of its own, made with it and removed with it. A machine that the cluster shows on any other network, or with a
  way out, is not used.
- **A branch makes room for the next.** In the earlier experiment too, a candidate's machine is removed as soon as it has been
  judged, with its disk and its network, so there are never more than `--parallel` of them and the source. One that cannot be
  removed ends the making of others, and the run accepts nothing. A run takes at most 64 candidates.
- **Virtax cleanup goes by label**, so it also finds a machine whose creation ended in `outcome-unknown`. It checks the
  label again before each removal, and stops machines that never started, which the cluster would go on trying to start.
- **A machine that does not start is a failure with a reason:** the one the cluster gives.
- **A command in a machine has a limit on its time and on its output.** The machine ends it when its time is up, in whole seconds.
  Then it counts as timed out if a signal ended it after its time by the clock here. Exit code 128 is a code like any other, and a
  signal before that time is no timeout. A command that writes more than 4 MiB is left, and its answer counts for nothing. Where
  nobody can say how a command ended, there is no result.
- **The files of a machine are read within limits too:** 32 directories deep, 10,000 names, 16 MiB for one file and 64 MiB for
  all, in two minutes. Beyond one of them there is no manifest, and not half of one.

## What is confirmed and what is not

| | |
| - | - |
| **Confirmed by tests here** | The search and its claims, against brute force. The three diagnoses, their refusals to claim, Ctrl-C and `kill -9` without leftover processes, on MOCK. The benchmark on MOCK: equal answers in both arms, pairs, thresholds, and no comparison. The viewer: valid, changed, malformed, contradictory and hostile reports, on a stand-in for a browser's document. For the earlier experiment: the verdicts, branch isolation, the parallel limit, equal digests, tamper detection, failure handling, Ctrl-C and cleanup, also on MOCK |
| **Confirmed on simulated clusters** | The smoke test and the provider compile against `virtax` 0.1.21 and run over its protocol on `virtax/testing`, the vendor's in-memory control plane. It has no machines, so the tests play their insides. The smoke test finds out forks that boot afresh, a counter restored in another process, missing or shared disks, shared memory, an open network, machines that reach each other or that nobody can reach, a machine that never starts, and leftovers |
| **Confirmed on simulated machines** | A diagnosis over the SDK's protocol. It refuses forks that boot afresh, forks in another process and forks that share memory, removes each branch with its disk before the next, and gives no machine a way out. The benchmark over the same protocol, whose times are never compared. On a prepared disk: one disk from the image in a run, a copy of it for every machine that boots, and nothing left after refusals, failures and a stop |
| **Confirmed on this computer alone** | Several tenants: tokens, whose a thing is, limits, credits, workers that are killed, and two processes that want the last room. On MOCK, with incidents of this repository. Never on a cluster, which is refused |
| **Confirmed on a real PostgreSQL, in local containers** | The incident `orders`: the state before the failure clean twice, the failure twice, 14 events to 3 with every shorter trace replayed, each deletion twice, four repairs, a fresh start, and the same digest from a second run. By PostgreSQL's own word, that the order's transaction is open. Lock waits, a refused serialization, a lost connection, a server or an application that fails, and Ctrl-C and `kill -9` without leftover containers. A second application with a bug of another kind on the same adapter. A third that tries to get at the agent, the server and the evidence, and is refused 32 times. Version 7: `orders` and `holds` by the strict rule, every shorter trace by two agreeing replays, 70 and 49 of them, and the same digest for `orders` from a second run. **No memory was captured** |
| **Confirmed in a browser** | The viewer and the judge demo in a Chrome of the tests' own, without a network: a report, a changed one, a file that cannot be read, the keyboard alone, contrast in light and dark, reduced motion, and phone width. Not tried: Firefox, Safari, a screen reader |
| **Confirmed as local processes** | The counter service and the probe, on macOS. No machine and no fork |
| **Confirmed on real Virtax** | The smoke test (RAM and disk inheritance, source/fork isolation, egress blocking), the diagnoses of checkout, inventory and orders with their repairs, both benchmarks, and zero remaining resources, each with the version named [above](#recorded-on-real-virtax--26-and-27-december-2026) |
| **Additional live V5 checks** | Signed smoke and diagnosis, read-only reconciliation, prepared-disk content comparison on `ff3da42`; controlled crash recovery on `1035462` removed all seven resources, with a concurrent recovery refused while the lease was held. Independent inventory checks showed zero remaining machines, points, disks and networks. |
| **Additional live V6 checks** | On `afd0b72`, the strict capture policy and process-identity checks ran throughout both smoke tests, PostgreSQL reproduction and diagnosis, and the prepared-disk benchmark. A controlled `kill -9` left seven journal-owned resources and one frozen disk managed by Virtax; the reaper dry-run removed nothing, the explicit removal closed the journal, the frozen disk disappeared with its point, and independent lists were empty. The repeat was a no-op. Late arrivals and a second journal copy were tested on the simulated cluster, not a live multi-host deployment. |
| **Additional live V7 checks** | On `4de835e`: two signed smoke tests, one for each image; the captured moment of `orders` clean twice and the failure from it twice; `orders` diagnosed twice and `holds` once by the strict rule, for shorter traces, repairs, controls and fresh starts; and the prepared-disk benchmark. After each of the seven runs the cluster was asked for machines, points, disks and networks from outside RewindLens, and had none left |
| **Not yet verified live** | `--confirmations` above 2, and a strict run that ends as inconclusive because two replays disagree: both are tested here only. WooCommerce, which never ran on Virtax. Cross-host journal handover, arbitrary interruption and network drift during execution, host-service isolation, physical deletion or encryption guarantees, physical CoW/IOPS/bandwidth consumption, and a shared multi-tenant cluster. The broker uses MOCK and refuses the latter. The checkout and inventory diagnoses and the cold comparison are of earlier versions, and were not made again with version 6 or 7. |

## Limitations

- **MOCK captures no memory.** Diagnoses rebuild their forks from a known warm-up. A real incident has none that anybody
  could replay, and that is the case for forking memory. MOCK cannot make it.
- **Applications have to let themselves be stopped.** Those of the first three incidents are written for the scheduler. An
  HTTP service on PostgreSQL needs gates in its source, and only what lies between gates is told apart. RewindLens cannot
  take a program as it is and steer its timers, threads and network.
- **In the first three incidents the application and its host share a process,** and the gateway and the database are simulated
  in it as well. Code that sets out to deceive could forge the books. With PostgreSQL they are three users of the machine, and
  [SECURITY.md](SECURITY.md) says what that keeps out and what not.
- **`fixes` means that four rehearsals passed,** and nothing about a fifth. With `--exact` each of them took at least two replays that agreed,
  which is no probability. Without it, and in every live diagnosis above from before version 7, each was one replay.
- **A cluster is for the incidents of this repository.** Your own data, application or image runs with mock or in containers here. To put one on a
  cluster takes a change to [`src/live/approved.ts`](src/live/approved.ts) by somebody who has read all of it.
- **A cluster may not say which image it booted.** The one these runs were made on never named a digest. So an image has to be
  given by its digest there, and a smoke test on a tag vouches for nothing.
- **MOCK is not a security boundary.** Node's permission model keeps a branch from other files and from starting
  programs, but in Node 22 it does not block the network. Do not run code you do not trust on it.
- **A candidate shares a process with the harness.** Careless cheating is caught. Code written to deceive could still
  forge its books from inside. Moving the gateway out of the branch would close that.
- **The outside world is not forked.** Whatever a captured program talks to has to be simulated or blocked.
- **The digest is no signature.** It finds a changed report. It does not prove who made it. Of all files only the evidence of a smoke
  test can be signed.
- **An oracle is only as good as its scenarios.** `accepted` means that these six passed.
- **A killed RewindLens cleans nothing up.** After `kill -9`, delete `.forklab/sandboxes/` by hand, and on a cluster use
  `recover` as above, or have [the reaper](guides/recovery.md) set up before. What the cluster never answered stays open there until something is known about it.
- One subject, one capture per run, whole-file patches. The mock provider was tested on macOS, and the smoke and diagnosis commands on Linux x86-64.

## Next steps

1. **Extend the benchmark** to more workloads and hosts; retain all inconclusive runs.
2. **Verify the live timeout behavior** of the earlier experiment's exec path.
3. **Repairs by an AI agent** that is given the witness, against one that is given the log.

## Branches and licence

What is on a branch is not on `main` before it is reviewed and merged, and the judge demo that is online is the one in `docs/` on
`main`. The demo says on the page which version of the code each of its figures is from.

**No licence has been chosen.** All rights are reserved, and `package.json` says `UNLICENSED`. That the code can be read here
gives nobody the right to use, change or distribute it, beyond what GitHub's terms allow everybody on GitHub. What it depends
on, and what is in its machine images, has licences of its own.

## Sources

[Virtax](https://github.com/boxd-sh/virtax), its [TypeScript SDK](https://docs.virtax.dev/reference/typescript-sdk),
[points](https://docs.virtax.dev/concepts/points), [forking](https://docs.virtax.dev/build/fork) and
[isolation](https://docs.virtax.dev/build/isolate), read on 2026-12-26.
