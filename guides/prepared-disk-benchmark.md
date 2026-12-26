# The benchmark on a prepared disk

`benchmark --boot pristine` asks a stricter question than the original benchmark: is it quicker to fork a warm program for
every replay, or to start again **from a disk that is ready and waiting**, and warm up each time?

**State of 27 December 2026: tested on MOCK and on simulated clusters. It has not been run on Virtax, and there are no live
figures for it.** The recorded V2 result, 67.901 s against 185.993 s, is of the original mode. There every restart made its
disk from the image. It stays as it is, and neither result may be read as the other.

## What is the same, and what is not

One disk is made from the image, once, before anything else. It is called `forklab-pristine`, has a label of its own, and is
given to no machine. Every machine that boots, in either arm, boots a copy-on-write copy of it.

| | Fork | Restart |
| - | - | - |
| Once in a sample | Copy the prepared disk, boot the source, warm it up, capture memory and disk | Nothing |
| **Kept** while others replay | The source machine and the captured point | Nothing |
| For every replay | Copy the point's disk, carry on from the point's memory, replay, remove | Copy the prepared disk, boot, warm up to the same state, replay, remove |
| Asks the registry | Never | Never |

Both arms have the same trace, seed, warm-up, application, invariants and selections, and as many replays at once as
`--parallel` says. The fork arm holds one machine more than that, its source. The report counts it.

Preparing the disk and removing it are timed by themselves and are in the time of neither arm. The report then also gives the
mean time of a replay and of a sample with **all** of that charged to each arm, as if it had been the only one.

## What it needs

- A cluster set up as in the [README](../README.md#run-it-on-a-virtax-server), with `VIRTAX_API` and `VIRTAX_API_KEY` set, and
  `npm ci --omit=dev` done in a copy of this branch.
- A smoke test that passed within 24 hours, on the same cluster and build, **with the same `--image`, letter for letter**. The
  capture code is that of `f8bc151`, so a proof made with that commit is accepted here.
- An image that can be pulled without a sign-in. It is asked for once in a run, and once in the smoke test. Give it by digest,
  `<image>@sha256:…`: in the recorded live runs the cluster named no digest for a tag.
- Room for `--parallel` machines of 1 GiB and one more, and for the 10 GiB disks, which take up only what is written to them.

## The commands

```bash
node src/cli.ts smoke --live --image <image@digest> --wait 300000
```

First one short pair. It shows that copies of the prepared disk boot there, and how long a pair takes. It compares nothing:

```bash
node src/cli.ts benchmark --boot pristine --provider virtax --image <image@digest> --proof .forklab/live/<run>/smoke.json --workload 20000 --pairs 1 --parallel 2 --wait 300000 --timeout 180000
```

Then the measurement, with the warm-up and the parallel replays of the recorded V2 run. Six pairs and not five, so that each arm
goes first three times:

```bash
node src/cli.ts benchmark --boot pristine --provider virtax --image <image@digest> --proof .forklab/live/<run>/smoke.json --workload 1000000 --pairs 6 --parallel 2 --wait 300000 --timeout 180000 --time 7200000
```

The same with PostgreSQL, whose warm-up has no length to choose. The image and its smoke test are then those of the
[PostgreSQL guest](postgres-guest.md):

```bash
node src/cli.ts benchmark --boot pristine --incident orders --provider virtax --image <image@digest> --proof .forklab/live/<run>/smoke.json --pairs 6 --parallel 2 --wait 300000 --timeout 180000 --time 7200000
```

Check a report's digests, and work out every figure again from its raw samples:

```bash
node src/cli.ts verify .forklab/benchmarks/<run>
```

The exit code is 0 when it was measured, 2 when it was refused before anything was made, 3 when it is inconclusive, and 4 when
something could not be removed.

`--time` covers the planning and the samples and is looked at before each pair. Preparing the disk comes before it and has
`--wait` as its limit. Give all the pairs you want in **one** run: a report never takes samples from another.

## What to look for

- `Boot disk    dsk_…, made once from <image>`, and `0 from the image` under `Made` in both arms. In the restart arm there are
  as many copies of the prepared disk as replays, and in the fork arm one for each sample.
- `Equivalence  all n replays gave the verdict and the observation of the diagnosis, in both arms`.
- `Pair 1 … Pair 6`: every pair, with the arm that went first. The comparison is the median of what each pair gave.
- `Amortized`, for the same with preparation and removal in it.
- `Cleanup      … 0 left`.

**It is compared only** when the cluster is live, the proof accepted, 5 pairs or more were asked for, and every one of them is
whole and gave the diagnosis's answers. One failed sample withholds the comparison. It stays in the report with its reason, and
its partner is in no figure either. It can go against forks, and is printed the same way then.

## If it is killed

Ctrl-C removes everything. After `kill -9` look for **two** labels, both of which are printed before anything is made. The
prepared disk is not under the run's own:

```bash
vx disk list --label forklab-run=<run>-pristine
```

The rest is as in the [README](../README.md#8-check-that-nothing-is-left).

## Limits

- **Preparing is no cold pull.** The smoke test has the cluster fetch the same image a moment earlier, and Virtax fetches an
  image once. The time is that of making a disk from what the cluster may have already.
- **The disk is not pinned.** A worker reads its layers from the pool when it first needs them. The diagnosis that plans boots
  copies of the same disk before the first sample, so neither arm is the first to read it. With several workers it can still
  matter where a machine is placed.
- **Nobody seals the disk.** Virtax freezes only the disks of points. What is relied on is that no machine is ever given this
  one. After the last sample the cluster is asked whether something uses it and whether it has its size. Its content is not read.
- **Copies are checked against the digest only where the cluster gives one.** Otherwise what counts is that they are copies, and
  the reference of the proof.
- **The planning is timed in neither arm,** and is not in the amortized figures. A person who debugs pays for it with either.
- **A restart can be made quicker still,** as with a pool of machines that have booted and wait. This mode has none.
- There is no third arm that makes disks from the image. `--boot image` is the original mode, in a run and a report of its own,
  and asks for a disk from the image for every machine it boots.
- The report has the schema `rewind.prepared-benchmark/1`. `verify` reads it. `view` and `publish` refuse it. It names machines
  and disks, so read it before you share it.
