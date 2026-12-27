# Several tenants on one computer

`service` does the jobs of several tenants from one store. Each tenant has tokens, limits and credits of its own, and sees nothing
of the others. It is the part of a hosted service that can be built and tried without one: who may ask, what belongs to whom, how
much each may take, and what happens when something dies halfway.

**It is not a service that can be offered to anybody.** It runs the incidents of this repository on MOCK, as processes of this
computer. It has no address and listens to nobody. On a cluster it refuses every tenant, no option changes that, and
[the reasons](#why-it-refuses-a-cluster) are not ones that this program can remove.

## Try it

The operator makes a tenant with credits, one of which is one processor for one second, and a token:

```bash
node src/cli.ts service tenant acme --credits 3600
```

```bash
node src/cli.ts service token acme --out .forklab/acme.token
```

The tenant asks for a job, by the name of an incident and nothing else of its own:

```bash
node src/cli.ts service submit --token .forklab/acme.token --incident checkout
```

The operator has a worker do what waits. It ends when there is nothing more to do:

```bash
node src/cli.ts service work
```

```bash
node src/cli.ts service jobs --token .forklab/acme.token
```

`show`, `cancel` and `retry` take a job's id and a token. `status`, `revoke`, `shut-out` and `resolve` are for the operator.

## Who does what

```text
tenant ── token ──> Broker ──> Store <── Worker ──> TenantLab ──> Lab (MOCK)
                    may ask    knows     does       asks the      makes, forks,
                    and see    and holds jobs       store before  removes
                    its own    room                 every step
```

- **The broker** is all that a tenant reaches. Each call takes a token, and who is asking comes from that alone. There is no field
  for a tenant's name. It makes and removes nothing, and holds no key.
- **The store** is one SQLite file, `.forklab/service/service.db`. It has the tenants, digests of the tokens, the jobs, each thing that was
  made, and what is reserved. Every change looks and writes in one step, so two processes cannot both take the last of something.
- **The worker** holds the way to the machines. No tenant reaches it.
- **The lab of a job** stands between the worker and the machines. Before every start, capture, fork and command it asks the store
  whether this worker still has the job, whether the job may go on, whether that very machine or snapshot was made for this job, and
  whether there is room in what was reserved.

## What it holds against

| Somebody tries | What happens |
| - | - |
| To ask without a token, with a made-up one, one that has ended or was revoked | The same refusal for all of them. Only the operator can see which it was |
| To name another tenant's job, to read, cancel or retry it | The same words as for a job that never was |
| To say in the order who they are, or to bring a trace, a file, an image or a command | An order takes the name of an incident, a time and how many at once. Any other field refuses it |
| To have two jobs take the last room at the same moment, from two processes | One of them gets it |
| To take more than a limit, or to wait in line without an end | Refused before anything is made, or given up after its time. What waits has its credits set aside |
| To get room back by having a job fail, stop or lose its worker | It is given back only when nothing of the job is there any more, by the store's own account |
| A worker that slept while another took its job over, and wakes up | Its number is too low, and it changes nothing |

Each line has a test in [`test/unit/service.test.ts`](../test/unit/service.test.ts) or
[`test/integration/service.test.ts`](../test/integration/service.test.ts), the last ones with processes that are killed.

**What is taken for granted.** Whoever can read or write `service.db` is the operator. Between people who share an account on this
computer a token keeps nobody out. The clock of this computer decides when a token ends. SQLite's locks hold on a disk of this
computer. On a network file system they may not, so do not put the store there. Node calls its SQLite module experimental.

## Limits

They hold for one tenant and for all together: machines, snapshots, disks, processors, memory, the size that disks may grow to, jobs
under way, jobs that wait, machines that one job may make in all, and time. The figures are in
[`src/service/limits.ts`](../src/service/limits.ts) and are small on purpose. The most that a job can hold at one moment is reserved
before the first thing is made. Credits are set aside for its longest time, and what it did not use is given back. A
job whose worker was lost is charged in full, since nobody knows how long it went on.

**Storage is counted by what things may grow to.** That is a limit of this program on itself and no measure of a disk. Nobody says
what they take up.

## When something goes wrong

- **The worker dies.** Its job stays reserved. When nothing has been heard of it for a while, the next worker takes the job over,
  removes what is left where that can be shown, and only then gives the room back.
- **It cannot be shown.** The job is `unclean` and keeps its room. `retry` has a worker look again, and
  `resolve <job> --not-made "<how you know>"` closes it on the operator's word, which is kept with it.
- **The store is lost.** Then nobody knows whose anything is. Copy it only while no worker is at work, together with `service.db-journal` if
  there is one. An older copy that is put back has forgotten what was made and spent since, and nothing here notices that.

## Why it refuses a cluster

A count of machines is no wall. For tenants who do not trust each other, a cluster would have to keep them to the following, or show
it. The installed SDK, 0.1.21, has no field and no call for any of it, and nothing in the vendor's documents that were read promises it:

| What | Why it matters |
| - | - |
| Storage of each tenant | One could fill the pool for all |
| Network bandwidth, and disk operations a second | One machine could take a disk's or a network's time from the others |
| Physical room | What workers say is free is that of one moment, and no call reserves it |
| Isolation from the host | Nothing says whether a machine without a way out reaches its worker or a service there |
| A key for each tenant | A key is for all of the cluster. Whoever finds a hole in this program has everything |
| Erasing | Nothing says when removed memory and disks are overwritten, or whether they are encrypted |

No later part of this program changes that. The list of what may get into a machine keeps real data out, and is no wall between tenants. The
[reaper](recovery.md) removes what a run left, and does not erase it.

The list is in [`src/service/platform.ts`](../src/service/platform.ts). **Before that changes, each of these has to be shown on the
cluster itself**, by a limit that is hit or a wall that holds, and not by somebody's word in a setting.

What else is missing before anybody could be let in from outside, and is not here in part either: an address with TLS, a limit on how
often somebody may ask, people and their sign-in instead of a file with a token, code of a tenant's own, for which nothing here is a
sandbox, backups that are tried, and somebody who is called when a job stays `unclean`.
