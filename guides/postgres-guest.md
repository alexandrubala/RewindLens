# The machine image for PostgreSQL

The incident `orders` needs PostgreSQL beside Node in its machines. This is how the image is made, what a Virtax cluster needs
to use it, and the order in which to show it there.

<!-- evidence:guest -->
**Version I (`4de835e`) ran on Virtax on 27 December 2026**, in the published image for x86-64:

```text
ghcr.io/alexandrubala/rewindlens-guest-postgres@sha256:f16352aa77253f9f6410219f78924dc1aa107c44253e2fad099a578447e50ea5
```

Its smoke test passed (`20261227T213511Z-73c479ed`), `reproduce` found the captured moment clean and the failure from it, each 2 times
(`20261227T214104Z-39f6dcc8`), and `orders` was diagnosed twice (`20261227T214221Z-f4881733`, `20261227T214553Z-c289b856`), with the same conclusions down to their digest: 14 events to exactly 3, with
all 70 shorter selections ruled out by 140 replays, and 22/22 tests of repairs, controls and fresh starts confirmed by 44. In each run 184/184 forks had all 17 marks of the captured moment, and 607 resources were removed, 0 left.

The second shop, `holds`, ran once (`20261227T214922Z-d3719b25`): 14 events to exactly 3, with all 49 shorter selections ruled out by 98 replays, and 26/26 tests of repairs, controls and fresh starts confirmed by 52. 152/152 forks had all 17 marks. 170 replays, 517 resources removed, 0 left.
It is a model of our own. [What it has to do with WooCommerce](woocommerce-70974.md), and what it does not, is said there.

**Trivy 0.77.0 knew of nothing in that image on 2026-12-26**, in 45 packages of Alpine and 15 of npm. That is no proof that it has no holes.

Versions H (`afd0b72`, `20261227T190936Z-05b6e118`), C (`b1ebe39`, `20261226T231155Z-2dbeb6c3`) and A (`f8bc151`, `20261226T221213Z-dd7c11ed`) had come to the same conclusions about `orders` before, each
with an agent of its own. They replayed most of the shorter selections, and each test of a repair, **once**. Their digests are others, since a digest
covers that, the budget and the agent too. The build compares all the rest of what it covers, and stops when any of it differs.

The data is synthetic and the PostgreSQL is real. It was no incident in production. The agent comes in with the machine's command,
so a change to it needs no other image. What a version has not run on a cluster is not shown there by an earlier one.
<!-- /evidence:guest -->

## What is in it

[`guest/postgres/Dockerfile`](../guest/postgres/Dockerfile), and nothing of RewindLens or of any application. Both come in as
the machine's command, so a change to either needs no new image.

| Part | Version | Held by |
| - | - | - |
| Docker Official Image `postgres:17-alpine` | PostgreSQL 17.12 | digest `sha256:84962f84…db325` |
| `node` from the Official Image `node:22-alpine` | Node 22.24.0 | digest `sha256:83d923b3…96400` |
| `pg` and what it needs | 8.23.1 | `package-lock.json`, no install scripts |
| `busybox`, `busybox-binsh`, `ssl_client` | 1.38.0-r13, in place of r9 | SHA-256 of each package, and Alpine's signature |
| `krb5-libs` | 1.22.5-r0, in place of 1.22.4-r0 | the same |

Both bases come from AWS's public mirror, as in the live benchmark, since Docker Hub limits anonymous pulls. The four packages come
from Alpine's own server. Their SHA-256 for both platforms are in the Dockerfile. **When Alpine replaces one of them the build stops**
with a 404 and not with another version. Then look up the new one, put in its digests, build and scan again.

Three things of the PostgreSQL image are taken out, since nothing here starts through them: `gosu`, the entry point with its two
helpers, and `/docker-entrypoint-initdb.d`. No program in the image has the setuid bit. It has one layer, so what was
removed is not in there underneath either. It has two users more, `rewind` 901 and `rewind-app` 902, no entry point, and names no
user to run as, since [the command starts as root](../SECURITY.md#three-users-in-a-postgresql-machine).

## What a scanner finds in it

Trivy 0.77.0 with its database of 26 December 2026, 19:10 UTC, on the image as it is built:

| | Findings | Distinct | Critical | High |
| - | - | - | - | - |
| Before: the image that was published first, x86-64 | 79 | 71 | 1 | 30 |
| Now: x86-64, `sha256:ad0e3ff2…8762ae` | 0 | 0 | 0 | 0 |
| Now: arm64, `sha256:34a7cb30…d19644` | 0 | 0 | 0 | 0 |

Of the 79, 66 were in `gosu`, which was built with an old Go and which nothing here ever ran, and 13 in the four packages above.

**Zero findings does not mean that there are no holes.** It means that this database knew of none that day in what Trivy can
read: 45 packages of Alpine and 15 of npm. It does not see `node` and `postgres`, which are no packages in there. By hand: 22.24.0 and
17.12 were the newest releases of their lines on that day. Scan again before you publish an image, since the list grows every day:

```bash
trivy image --scanners vuln rewindlens-guest-postgres:hardened
```

## Try it here first

It takes Docker, and nothing on this computer besides:

```bash
npm run guest:build
```

```bash
node src/cli.ts reproduce --incident orders --provider container
```

```bash
node src/cli.ts diagnose --incident orders --provider container --exact --parallel 4
```

`reproduce` makes six containers, `diagnose --exact` 202. Every one has the limits in [adapters.md](adapters.md#what-is-locked-down),
carries the label `rewindlens-run=<run>`, and is removed, also after Ctrl-C. After `kill -9` they end by themselves. Images are
never pulled by a run.

```bash
npm run test:postgres
```

These are the tests on real PostgreSQL. `npm test` runs them as well. Where there is no Docker or no image it leaves out all of
them with a line that says `SKIP NOT TESTED`, and its totals are smaller then. `test:postgres` fails instead.

## Build it for the cluster

The E5 host is x86-64:

```bash
docker build --build-arg SOURCE_DATE_EPOCH=0 --platform linux/amd64 --tag <registry>/<name>/rewindlens-guest-postgres:pg17.12-node22.24.0-hardened guest/postgres
```

Here it came to `sha256:ad0e3ff211e837192698e0d45193bca868eab3cb14205a0c3a0e461adc8762ae`, with Docker 29.8 on macOS. Two builds for
arm64 without a cache gave the same id twice. Another version of Docker may pack the layer in another way and come to another
id. The build needs a Docker that knows `ADD --checksum` and `RUN --network`, and both Alpine's server and AWS's mirror.

## Put it where the cluster can fetch it

- **It has to be pulled without a sign-in, from a public address.** Workers never fetch from a private address or loopback
  unless the cluster keeps credentials for that registry, and RewindLens names none when it makes a disk. The code that makes
  disks is the code the smoke test vouches for, so it was left alone.
- A free public package, as on GitHub's registry, is enough. The image holds only public software. **Publishing it is a step
  for a person:** RewindLens pushes nothing.
- **Use the digest and not the tag** in every command below, `<registry>/<name>/rewindlens-guest-postgres@sha256:…`, so that no
  other image can take its place between the smoke test and the diagnosis.
- **An image that you built yourself is refused on a cluster.** Only the one that is named at the top is known here, from where it was published, and no
  option takes another. In local containers yours runs with `--provider container`. To have it approved, look through it with
  `docker save <image> --output <file>` and `node src/cli.ts scan-image <file>`, read what that finds, and put its place and digest into
  [`src/live/images.ts`](../src/live/images.ts) in a commit that is reviewed. Nothing says that a worker compares the digest with what a registry sends.

## What a machine needs

| | |
| - | - |
| Memory | 125 MiB at most, measured in a container at the captured state. A Virtax machine has 1 GiB unless told otherwise |
| Disk | 43 MB for the database, on top of the image's 440 MB. A boot disk is 10 GiB |
| Processors | One is enough. x86-64 without extensions such as AVX2 will do, as far as the packages say. The same two programs ran on the E5 on 26 December |
| Kernel | **System V shared memory** (`CONFIG_SYSVIPC`). PostgreSQL takes one segment of 56 bytes. `/dev/shm` is not needed. The machines had it on 26 December, when PostgreSQL started there. Without it the first command says `could not create shared memory segment` |
| Rights | The command starts as root, which is what Virtax does with an image that names no user. It needs `CHOWN`, `SETGID` and `SETUID`, and gives all of it up once the application is started |
| Network | None but loopback |
| Command | 47 KB, the longest argument 35 KB. The cluster took 47 KB in version C |

## Show it on the cluster

In this order, with `VIRTAX_API` and `VIRTAX_API_KEY` set as in the [README](../README.md#3-give-it-the-cluster). A proof holds
for one image, so the smoke test comes first, with this one:

```bash
node src/cli.ts smoke --live --image <image@digest> --wait 300000
```

Then the captured state, clean twice, and the full failure from it, twice. This is six machines, and it shows whether the three
users can be set up there:

```bash
node src/cli.ts reproduce --incident orders --provider virtax --image <image@digest> --proof .forklab/live/<run>/smoke.json --wait 300000
```

Then the whole diagnosis:

```bash
node src/cli.ts diagnose --incident orders --provider virtax --image <image@digest> --proof .forklab/live/<run>/smoke.json --exact --parallel 4 --wait 300000 --time 3600000
```

What to look for in the report:

- `Continuity   n of n forks began with all 17 marks of the source's processes, connections and open transaction`. It is this
  line that containers cannot give. If a single fork lacks one, the outcome is inconclusive.
- `Witness      3 events`, `p06 p08 p11`, and the four repairs: fixes, does not fix, does not fix, regression. For `--incident holds` it is
  `h05 h07 h11`, and of five repairs two fix, two do not, and one breaks ordinary business.
- `Fresh start  invalid. p11 cannot happen`: a database started anew has nobody waiting at the gate.
- `Cleanup      … 0 left`, and nothing with the run's label in `vx machine list`.

A copy to show, without the names of machines, processes, connections or the cluster:

```bash
node src/cli.ts publish .forklab/diagnoses/<run>
```

It writes what it names field by field, then searches the text for this run's own private values and for anything that looks
like an address, a path, an id or a token, and writes nothing if it finds one. A report with words that are not this
repository's own is not published before somebody has read it:
[Before a report gets out](../SECURITY.md#before-a-report-gets-out).
