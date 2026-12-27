# What a killed run leaves, and how it goes

`kill -9`, a second Ctrl-C or a power cut ends a run without its cleanup, and on Virtax nothing ends by itself. This is how what it
left is found and removed later, by another process, and which settings are yours to choose. What the parts hold against is in
[SECURITY.md](../SECURITY.md#what-a-killed-run-leaves). All of it was tried on the vendor's in-memory control plane, with real processes
and a real `kill -9`. The reaper was also tested on real Virtax with version `afd0b72`: after a controlled `kill -9`, its dry-run left the inventory untouched, explicit removal removed all seven journal-owned resources, the frozen disk managed by Virtax disappeared with its point, the journal closed, and all four resource lists were empty. A repeat was a no-op. The second copy was not tested on an independent live storage device.

| Command | Looks at | Removes |
| - | - | - |
| `recover` | The journals of this computer | Nothing |
| `recover <run>` | One run on the cluster, and prints a plan | Nothing |
| `recover <run> --confirm <digest>` | The same, once more | What stands in that very plan |
| `reconcile` | All journals and all that is on the cluster | Nothing, ever |
| `reap` | The runs here whose process is gone | Nothing |
| `reap --remove` | The same | What the journal of such a run knows, when all below is shown |

## When the reaper removes something

```bash
node src/cli.ts reap
```

This says what would go. With `--remove` it goes. That is a word of yours that lasts for as long as the command does, so read what it says without
it first. For each run **all** of this has to be shown:

- its journal is whole, each line naming the one before it, and its copy, if there is one, has nothing more,
- it was begun on this very computer, by the number of the machine and not by its name, and was not handed over,
- its process is gone, by the word of this computer's own system,
- it is the same cluster, and each thing has the run's label and the mark that stands in that journal alone,
- the plan is the same twice: before the journal is claimed, and after,
- nobody else is at it: one reaper for each data directory, and one claim for each journal, looked at again before each removal.

Whatever is not shown stays and is named as `for somebody`. **A label or a date removes nothing.** `OVERDUE` is only said. Neither is a thing taken
that the journal does not know, one of two with the same name, or more than 200 in one run.

After a failure a run has its turn again after 1 minute, then 2, 4 and so on, up to an hour. After three looks in a row without an
answer the cluster is left alone too, for 1 minute at first and for up to an hour later. Both are in `.forklab/reaper.db`, so whoever starts the reaper anew does not begin from the
front. **Something that had no answer is looked for once an hour without an end.** No time that passes closes it, and until then its run is
not called finished. The exit code is 4 while anything is left, and 3 when the cluster gave no answer.

## What comes late

A call without an answer can still be carried out, also after its journal was closed. `recover <run>` takes a closed run too:

- **By its id.** A thing that the journal once called gone, and that is there again, is planned like any other.
- **By its name and mark,** if there was an intent without an answer and exactly one thing fits it.
- **Two of one name, or something that the journal does not know,** is never taken by itself. Look at it, and if it is of that run, say so:

```bash
node src/cli.ts recover <run> --adopt <id>,<id>
```

That makes a plan with it, and takes a `--confirm` like every plan. Without the mark of the journal it is refused all the same. What was in the
journal before stays as it is: what comes late is written behind it.

## A second copy of the journals

A journal is what tells your things from other people's. If the disk with it is lost, so is that. `REWIND_JOURNAL_COPY` names a directory for a
second one:

```bash
mkdir -m 700 /mnt/<other-disk>/rewindlens-journals
```

```text
REWIND_JOURNAL_COPY=/mnt/<other-disk>/rewindlens-journals
```

From then on each line is written and synced in both places **before** the cluster is asked for the thing it names. If either fails, nothing is
asked for. The directory has to be there, for you alone, and on another device than `.forklab`. It is refused otherwise.

**That is all that is checked.** Two numbers of devices are no proof of two disks: two volumes of one disk have two, and so has a share of
this very computer. A copy that outlives the computer has to be on something that does, and only you can see to that:

- another physical disk, or storage of another host, in another room if a room can be lost,
- mounted so that `fsync` waits for the far side (NFS with `hard` and without `async` on the server), or it is a promise and no copy,
- there before a run begins. Without it, runs do not begin. That is meant.

If the first journal lost lines, is damaged or is gone, `recover` says so, and nothing is removed until it is whole again:

```bash
node src/cli.ts recover <run> --from-copy
```

What was there is kept beside it. If the two say different things, neither is believed. **Having the copy is not having the run:** on another
computer it is refused, since nothing there can show that the first one's process is gone. A computer that will go away
[hands its runs over](../SECURITY.md#what-a-killed-run-leaves) before. After one that is lost for good, a person has to decide by the vendor's own lists.

## Let something run it

RewindLens installs nothing. These are examples to read, change and put in place yourself. Each runs **as the user who runs
RewindLens, on that computer and not in a container**: from anywhere else nobody can see that a process is gone, and then nothing is removed.
The settings are in a file with mode 600, never in the unit or the crontab. Use a key of its own, with an end:

```text
VIRTAX_API=https://<name>
VIRTAX_API_KEY=<key>
REWIND_JOURNAL_COPY=/mnt/<other-disk>/rewindlens-journals
```

**systemd**, as `~/.config/systemd/user/rewindlens-reap.service`:

```ini
[Unit]
Description=Remove what killed runs of RewindLens left
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=%h/RewindLens
EnvironmentFile=%h/.config/rewindlens.env
ExecStart=<path>/node src/cli.ts reap --remove --most 5
TimeoutStartSec=30min
NoNewPrivileges=yes
```

and `rewindlens-reap.timer` beside it. The unit counts as failed while anything is left, which is for your monitoring to see:

```ini
[Timer]
OnBootSec=5min
OnUnitInactiveSec=10min
RandomizedDelaySec=60

[Install]
WantedBy=timers.target
```

Do not add `PrivatePIDs`, or `ProtectProc` with a user of its own: the processes of the runs have to be visible. A user's timers run
without somebody signed in only with `loginctl enable-linger`.

**cron**, which mails what is printed when the exit code is not 0:

```text
*/10 * * * *  cd <path>/ForkLab && set -a && . <path>/virtax.env && set +a && { out=$(<path>/node src/cli.ts reap --remove 2>&1) || echo "$out"; }
```

**launchd** on a Mac, in `~/Library/LaunchAgents`, with a script of your own that reads the settings and starts the same command:

```xml
<dict>
  <key>Label</key><string>local.rewindlens.reap</string>
  <key>ProgramArguments</key><array><string><path>/reap.sh</string></array>
  <key>StartInterval</key><integer>600</integer>
</dict>
```

**Under a supervisor** that wants a process that stays: `node src/cli.ts reap --remove --every 300`. One signal ends it after the thing in hand.

Try it before you rely on it: start a smoke test, end it with `kill -9`, look with `reap`, then let the timer do its work and compare with
`vx machine list`, `vx point list`, `vx disk list` and `vx network list`.

## What it cannot do

- **Remove what no journal here knows.** That stays for somebody with the vendor's commands.
- **Tell two computers apart that were made from one image,** if they share both their name and `/etc/machine-id`. Give each its own.
- **Act where the system has no such number,** as in most containers. There `recover` with a person who confirms is the way.
- **Tell a thing from a copy of it** that somebody with the cluster's key gave the same name and the same mark, while that is the only one there.
- **Erase.** The cluster no longer lists what was removed. What its storage still holds [is not known](../SECURITY.md#what-is-not-protected).
