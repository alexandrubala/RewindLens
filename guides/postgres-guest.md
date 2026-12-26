# The machine image for PostgreSQL

The incident `orders` needs PostgreSQL beside Node in its machines. This is how the image is made, what a Virtax cluster needs
to use it, and the order in which to show it there.

**State of 26 December 2026: built for x86-64 and arm64, and run in local containers, x86-64 under emulation. It has not been run
on Virtax.** No image
has been published.

## What is in it

[`guest/postgres/Dockerfile`](../guest/postgres/Dockerfile), and nothing of RewindLens or of any application. Both come in as
the machine's command, so a change to either needs no new image.

| Part | Version | Held by |
| - | - | - |
| Docker Official Image `postgres:17-alpine` | PostgreSQL 17.12 | digest `sha256:84962f84…db325` |
| `node` from the Official Image `node:22-alpine` | Node 22.24.0 | digest `sha256:83d923b3…96400` |
| `pg` and what it needs | 8.23.1 | `package-lock.json`, no install scripts |

Both bases come from AWS's public mirror, as in the live benchmark, since Docker Hub limits anonymous pulls. The image runs as
`postgres`, user 70, and has no entry point.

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

`reproduce` makes six containers, `diagnose --exact` 114. Every one has the limits in [adapters.md](adapters.md#what-is-locked-down),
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
docker build --build-arg SOURCE_DATE_EPOCH=0 --platform linux/amd64 --tag <registry>/<name>/rewindlens-guest-postgres:pg17.12-node22.24.0 guest/postgres
```

It is the same image each time. Two builds without a cache gave the same id, `sha256:1b55dedc98b96aa47ecb770819cd8274bc62f2110e5e9e3b559bcd7418655278`,
on Docker Desktop for macOS. Another version of Docker may pack the layers in another way and come to another id.

## Put it where the cluster can fetch it

- **It has to be pulled without a sign-in, from a public address.** Workers never fetch from a private address or loopback
  unless the cluster keeps credentials for that registry, and RewindLens names none when it makes a disk. The code that makes
  disks is the code the smoke test vouches for, so it was left alone.
- A free public package, as on GitHub's registry, is enough. The image holds only public software. **Publishing it is a step
  for a person:** RewindLens pushes nothing.
- **Use the digest and not the tag** in every command below, `<registry>/<name>/rewindlens-guest-postgres@sha256:…`, so that no
  other image can take its place between the smoke test and the diagnosis.

## What a machine needs

| | |
| - | - |
| Memory | 124 MiB at most, measured in a container at the captured state. A Virtax machine has 1 GiB unless told otherwise |
| Disk | 42 MB for the database, on top of the image's 440 MB. A boot disk is 10 GiB |
| Processors | One is enough. x86-64 without extensions such as AVX2 will do, as far as the packages say. It has not been tried on the E5 |
| Kernel | **System V shared memory** (`CONFIG_SYSVIPC`). PostgreSQL takes one segment of 56 bytes. `/dev/shm` is not needed. Whether the kernel in Virtax's machines has it is **not known**. Without it the first command says `could not create shared memory segment` |
| Rights | None. The agent gives up root if it is started with it |
| Network | None but loopback |
| Command | 36 KB, the longest argument 24 KB. The V2 incidents have 9 KB. Not known to be too long for the API, and not tried |

## Show it on the cluster

In this order, with `VIRTAX_API` and `VIRTAX_API_KEY` set as in the [README](../README.md#3-give-it-the-cluster). A proof holds
for one image, so the smoke test comes first, with this one:

```bash
node src/cli.ts smoke --live --image <image@digest> --wait 300000
```

Then the captured state, clean twice, and the full failure from it, twice. This is six machines, and it is the first time that
PostgreSQL starts there:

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
- `Witness      3 events`, `p06 p08 p11`, and the four repairs: fixes, does not fix, does not fix, regression.
- `Fresh start  invalid. p11 cannot happen`: a database started anew has nobody waiting at the gate.
- `Cleanup      … 0 left`, and nothing with the run's label in `vx machine list`.

A copy to show, without the names of machines, processes, connections or the cluster:

```bash
node src/cli.ts publish .forklab/diagnoses/<run>
```

It writes what it names field by field, then searches the text for this run's own private values and for anything that looks
like an address, a path, an id or a token, and writes nothing if it finds one. Read it all the same before you share it.
