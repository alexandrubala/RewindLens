# The benchmark on a prepared disk

`benchmark --boot pristine` asks a stricter question than the original benchmark: is it quicker to fork a warm program for
every replay, or to start again **from a disk that is ready and waiting**, and warm up each time?

<!-- evidence:prepared -->
**Version I (`4de835e`) ran it on Virtax on 27 December 2026**, run `20261227T215524Z-1731eb51`: 6 pairs, a journal of 1,000,000 entries,
108/108 replays as the diagnosis had them. The median was 18.392 s for the fork arm and 54.912 s for the restart arm, and
forking was faster in 6/6 pairs. Three figures follow, and they are not the same thing:

- **2.98×** is the median of the ratios of the pairs. It is the one to cite, since the two arms of a pair ran next to each other.
- 2.99× is the ratio of the two medians.
- 2.60× is what is left for each replay when the preparing (25.929 s) and the removing (0.056 s) of the disk are charged in full to each arm.

455 resources were removed, and 0 left. The other live result, 2.74×, is of the
original mode, in which every restart made its disk from the image. Neither may be read as the other, and neither holds for other work.

Earlier versions made the same comparison. Their figures stay as they were recorded, and none of them speaks for the version above:

| Version | Run | Median of the pairs | Ratio of the medians | With the preparing |
| - | - | -: | -: | -: |
| B `56698dd` | `20261226T223006Z-07c382ad` | 1.79× | 1.81× | 1.60× |
| G `ff3da42` | `20261227T144933Z-01b750c8` | 3.25× | 3.25× | 2.75× |
| H `afd0b72` | `20261227T191222Z-6e95671b` | 2.98× | 2.97× | 2.59× |

A separate one-pair content check on version G compared 2,583 files and 165,029,374 bytes before and after the benchmark, with matching per-entry hashes. Volatile paths are excluded: this is not a whole-device hash. 18/18 replays matched; 165 removed, 0 left. One pair is not a timing comparison.
<!-- /evidence:prepared -->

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
  capture code has changed since the recorded runs, so a proof made with an earlier commit is not accepted here.
- One of the [two images that are known here](../README.md#5-a-diagnosis-on-microvms), by its digest, `<image>@sha256:…`. Any other is refused, in the run
  and in the smoke test, and so is a tag.
- Room for `--parallel` machines of 1 GiB, or of what `--memory` says, and one more, and for the 10 GiB disks, which take up only what is written to them.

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

`--time` covers everything from the first question to the cluster to the last sample: preparing the disk, which has `--wait` as
its limit besides, the planning and the pairs. No pair is begun after it. The one that is under way may be finished, for up to a
minute more, and is ended then. Removing things is not in it, and has a time of its own. Give all the pairs you want in **one** run: a report never takes samples from another.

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

## Pinning the disk

`--pin` has the cluster keep all of the prepared disk on the own disk of every worker that could run it, and waits for that, up to
`--wait`, before anything is measured. If one worker has no room for it, or is not done by then, nothing is measured: a pin that is
whole on some workers would help some samples and not others. The pin ends when the disk is removed, at the end of the run.

- **It costs room on every worker,** as much as the layers of the disk take up, for as long as the run lasts. So it is never
  done unless you ask for it, and points are never pinned.
- **It is another benchmark.** Both arms boot copies of the disk, and the restart arm boots more of them, so a pin can help it more.
  The report says `PINNED`, has `pinned` in `bootDisk`, and is not to be set beside one without.
- To see what a pin does on your cluster, run the same command twice, once with `--pin`, with the same pairs and workload and
  nothing else at work. The time that the pin took is in `evidence.preparation.disk.pinned`, and in the time of the preparation.
- **No run with a pin has been recorded,** and nothing here says that one pays.

## Comparing what the disk holds

What the cluster says of a disk is one thing, and what is on it another. By itself a run looks only at the first, and says so:
`contentsCompared` is `false`. `--compare-disk` has all files of the disk read before the first sample and once more after the
last. Each time a machine of its own boots a copy, reads, and is gone again before anything goes on. If the two readings differ,
the run is inconclusive and names the folders in which they do. If one of them could not be made, it is inconclusive as well.

- **What is compared** is one SHA-256 for each entry of the root: names, kinds, rights, owners, where links lead, and all bytes of
  the files. Not times, and not what every boot writes anew: `/dev`, `/proc`, `/sys`, `/run`, `/tmp`, `/var`, `/forklab`, and in `/etc`
  the host's name, `hosts`, `resolv.conf` and `mtab`. So a change in one of those is not found.
- **It is no digest of the disk's blocks,** and nothing the vendor vouches for. The program that reads comes from the disk itself.
  So this finds a change that came about, and not one by somebody who changed Node as well.
- **It is another benchmark.** The first reading may bring all of the disk to a worker's own disk, as a pin would. The report
  has `readWhole` in `bootDisk`. The time of both readings is in neither arm and is given by itself, and `--time` covers them.
- **No run with it has been recorded.** It has been tried on simulated machines and with folders in the place of a disk.

## What the disks did

Each run writes `storage.seen` events: for every disk and point when it can be used, and for every machine, disk and point right
before it is removed. They come out of answers that the run asks for anyway, so they cost no call. They have the size, whether it is
frozen, in doubt or pinned, the size of the machine that a point holds, and what a machine read from and wrote to its disks.

`null` is what the cluster did not say, and is not zero. Version 0.1.21 of the SDK never says how much a disk has of its own, what
it was made from, or how much a machine read and wrote. So **no figure here says what a copy costs in storage**. By the
vendor's documents a copy takes up only what is written to it, and a point keeps its machine's memory whole. `vx cluster pool` shows
what is used in all.

```bash
grep '"storage.seen"' .forklab/benchmarks/<run>/events.jsonl
```

Every run on a cluster ends with a summary of them under `Storage`, which the report has in `run.storage`, outside of all digests:
how many disks there were and how large they look, and how long copies and captures took. A sum over things of which one was not
spoken of is `null`, since it would look like a figure for all of them.

**What those times are not.** A copy is made without moving what is on the disk, so its time is that of the way to the cluster and
of its bookkeeping. It says nothing of how fast an NVMe is. The SDK has no figure for operations a second, for latency, for the
room that is used on a worker's own disk or for a limit on any of them. So `physicalBytes`, `operationsPerSecond` and `latencyMs`
are always `null` here, and nothing in this project can promise or enforce such a limit. Whoever needs those figures has to measure
on the workers themselves, with leave to do so.

## If it is killed

Ctrl-C removes everything. After `kill -9` look for **two** labels, both of which are printed before anything is made. The
prepared disk is not under the run's own:

```bash
vx disk list --label forklab-run=<run>-pristine
```

The rest is as in the [README](../README.md#8-check-that-nothing-is-left).

## Limits

- **Releases and cleanups take a little longer than in the recorded run.** Since then each thing that was removed is asked for once
  more by its id, in both arms, and that time counts. So do not compare those two stages with a report from before.
- **Preparing is no cold pull.** The smoke test has the cluster fetch the same image a moment earlier, and Virtax fetches an
  image once. The time is that of making a disk from what the cluster may have already.
- **The disk is not pinned, unless you ask for it.** A worker reads its layers from the pool when it first needs them. The
  diagnosis that plans boots copies of the same disk before the first sample, so neither arm is the first to read it. With several
  workers it can still matter where a machine is placed. See [above](#pinning-the-disk) for `--pin`.
- **Nobody seals the disk.** Virtax freezes only the disks of points. What is relied on is that no machine is ever given this
  one. After the last sample the cluster is asked whether it is still there, used by nothing, ready, neither frozen nor in doubt,
  and of the same size, architecture and image. The report has that under `evidence.inspection`.
- **What the disk holds is not compared, unless you ask for it.** The SDK has no digest of a disk's contents. Another disk in its
  place is found, and so is one that was grown or that a point holds. Bytes that somebody with the cluster's key changed are not.
  See [above](#comparing-what-the-disk-holds) for `--compare-disk`, and for what that cannot find either.
- **A disk that is in doubt is not used.** Virtax can say of a disk or a point that nobody can vouch for what it holds. Then no
  machine is started from it here, also on a cluster that would still allow that, and what was measured with it is inconclusive.
- **Written is not yet kept for good.** By the vendor's documents a flush in a machine returns once the storage server on its
  worker has the write in memory. It waits neither for the worker's own disk nor for the pool, and no setting changes that. A
  worker that dies without warning can lose what it had not pushed. So a disk or a point that is ready says that it can be
  used, and nothing here says that it would outlive its worker.
- **Copies are checked against the digest only where the cluster gives one.** Otherwise what counts is that they are copies, and
  the reference of the proof.
- **The planning is timed in neither arm,** and is not in the amortized figures. A person who debugs pays for it with either.
- **A restart can be made quicker still,** as with a pool of machines that have booted and wait. This mode has none.
- There is no third arm that makes disks from the image. `--boot image` is the original mode, in a run and a report of its own,
  and asks for a disk from the image for every machine it boots.
- The report has the schema `rewind.prepared-benchmark/1`. `verify` reads it. `view` and `publish` refuse it. It names machines
  and disks, so read it before you share it.
