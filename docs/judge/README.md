# Count it again yourself

Three diagnoses that version 7 (`4de835e`) made on real Virtax 0.1.21, with PostgreSQL 17.12, on 27 December 2026. Here is every single replay
of them, as a row. No sign-in, no cluster and no installation: Node 22 and these files.

```bash
node recount.mjs
```

It takes less than a second, reads only the files beside it, and uses none of the code that made the reports.

| File | What it is |
| - | - |
| [orders-1.json](orders-1.json), [orders-2.json](orders-2.json) | A vase that is sold twice, inside an open transaction. Two whole runs. Their private reports have the same digest of the conclusions |
| [holds.json](holds.json) | A lamp that is sold twice, between two transactions. A model of our own, and not WooCommerce |
| [manifest.json](manifest.json) | The bytes and the SHA-256 of each file, its run, and the digest of the private report |
| [recount.mjs](recount.mjs) | The recount. It is short, so read it first |

## What it counts

- **The files** are those of the manifest, byte for byte. The three SHA-256 are in the [guide for reviewers](../../guides/review.md#count-the-recorded-replays-without-running-anything) as well.
- **Every selection shorter than the witness** that can happen, worked out from the declared dependencies: at least two rows each, on branches with different numbers, with the same verdict and the
  same observation, and none that fails.
- **Every branch** was used once. No row is missing, and none is there twice.
- **Every test** of a repair, without a repair and on a fresh start: at least two rows that agree. From these it works out each verdict again.

One row less, one branch twice, an observation that differs or a verdict that was changed, and it says `DOES NOT ADD UP`.

## What it cannot show

- **That the rows are true.** They are what the files say. Somebody who makes up all of them, so that they agree, passes. No file is signed, neither by us nor by Virtax. The smoke tests before
  these runs were signed by the operator, and that signature is not in here.
- **What was left out.** These are copies, written field by field by [`publish`](../../src/evidence/publication.ts), which lets out only what it knows. The names of machines, processes, connections and the
  cluster are missing. So are the observations themselves: a number says which rows observed the same, and not what. That every fork had all 17 marks of the captured moment is only a count here.
- **What a test of a repair played.** For the search, a row names the events that were left out. For the tests it does not. So for these you can count that there are two and that they
  agree, and that the verdict follows from them. You cannot see which events they were.
- **That the program and its rules are right.** For that there is the source, and `node src/cli.ts diagnose --exact`, which finds a cause on your own computer.
