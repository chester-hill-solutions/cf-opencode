# Abrupt guest reset probe

Use this opt-in Linux fixture to test whether one acknowledged receipt and
its wake survive loss of the guest kernel and page cache. It exercises
local filesystems with synthetic data. No production database, credentials
or existing disk image are inputs. It does not qualify physical power loss,
loss of the host page cache, cloud volumes, backups or a controller.

## Stage on Debian 13 (trixie), amd64

Start in this directory with Bun 1.4.5 for glibc, Python 3.10+, Bash,
coreutils, findutils, xz and dpkg. Use trusted Debian packages from a
verified archive. The fixture executes their tools and runs `ldd` on Bun.
Allow at least 2 GiB of guest memory plus host overhead, 3 GiB of temporary
disk and several minutes. No KVM, root, host mounts or installation of
system packages is required.

```sh
(cd .. && bun install --frozen-lockfile --ignore-scripts --registry https://registry.npmjs.org)
stage=$(mktemp -d)
mkdir "$stage/sys"
(
  set -e
  cd "$stage"
  apt-get download linux-image-6.12.117+deb13-cloud-amd64=6.12.117-1 \
    busybox-static=1:1.37.0-6+b9 cpio=2.15+dfsg-2 seabios=1.16.3-2 \
    qemu-system-x86=1:10.0.13+ds-0+deb13u1 qemu-system-common=1:10.0.13+ds-0+deb13u1 \
    qemu-system-data=1:10.0.13+ds-0+deb13u1 e2fsprogs=1.47.2-3+b12 \
    libaio1t64 libbrlapi0.8 libcacard0 libcapstone5 libcom-err2 libdaxctl1 \
    libexecs1 libext2fs2t64 libfdt1 libndctl6 libpmem1 libss2 liburing2 \
    libusbredirparser1t64 libuuid1 libvdeplug2t64
  for deb in *.deb; do dpkg-deb -x "$deb" sys; done
)
python3 -B test_boot.py
python3 -B boot.py --sysroot "$stage/sys"
```

If the mirror has rotated, use a matching Debian archive snapshot.
The test host used libc6 2.41-12+deb13u4 and libgcc-s1 and libstdc++6
14.2.0-19. Check `ldd "$stage/sys/usr/bin/qemu-system-x86_64"` with
`LD_LIBRARY_PATH="$stage/sys/usr/lib/x86_64-linux-gnu"` and extract missing
libraries into that same sysroot. Keep one matching cloud kernel and
`virtio_blk.ko.xz` module there. The harness builds a private initramfs
from static BusyBox, Bun and its loader and shared libraries, the module,
guest script and frozen PGlite 0.6.3. Keep the staged binaries out of Git.

## Interpret the oracle

Run the five default profiles or append one `--engine` argument. Each gets its own
freshly seeded 256 MiB ext4 file created with `mkfs.ext4 -d`. QEMU TCG
boots a networkless x86-64 guest with a single virtio drive using
`cache=writeback`. The initial schema is closed before formatting. A
write boot issues one transaction with a fresh random receipt ID and
matching wake. A successful commit emits an ACK on serial without a
checkpoint or close. The external observer kills that QEMU process on
the complete serial line, verifies the signal and exact ID and boots a
read-only workload on the same disk. The guest mount can replay its
filesystem journal.

| Engine | Settings verified in the guest |
| --- | --- |
| `pg-default` | PGlite defaults, relaxedDurability false, fsync off |
| `pg-fsync` | Same with -F removed, fsync on |
| `sqlite-full` | Bun SQLite DELETE, synchronous FULL |
| `sqlite-extra` | Bun SQLite DELETE, synchronous EXTRA |
| `sqlite-dir` | DELETE and FULL, plus fsync of the database directory before ACK |

The separate `--engine pg-syncfs` diagnostic uses the pg-fsync settings,
then runs `/bin/busybox sync -f /data` **inside the guest** before ACK.
A nonzero exit prevents an ACK. This broad filesystem flush does not
establish ordered database writes or isolate errors by client. It is
not part of the default five trials.

Each JSON line records the outside ACK or observed pair. PASS requires
exactly one matching receipt **and** one matching wake. FAIL means the
observed state differs. BLOCKED means the experiment could not establish
the outcome. A missing setup dependency can abort before any trial.
Exit zero requires every selected trial to pass. A passing trial alone
never authorizes a storage migration. Serial latency and host scheduling
can affect how much data is written before termination. Preserve failing
results when repeating the experiment.

## Local observations on 2026-12-13

On the working tree based on `eb7c34b`, the default run returned exit 1.
The observer saw the complete ACK and confirmed SIGKILL for each trial.
One trial per profile, two fresh boots per trial, gave the following results.

| Profile | Receipts on reboot | Wakes on reboot | Match to outside ACK |
| --- | ---: | ---: | --- |
| pg-default | 0 | 0 | FAIL |
| pg-fsync | 0 | 0 | FAIL |
| sqlite-full | 0 | 0 | FAIL |
| sqlite-extra | 1 | 1 | PASS |
| sqlite-dir | 1 | 1 | PASS |

These losses rule out treating either tested PGlite setup or DELETE/FULL
alone as proven durable under this reset. The successful controls warrant
further testing with repeated resets, storage faults and realistic workloads.

A separate `--engine pg-syncfs` run returned exit 0. After the outside
ACK and SIGKILL the second boot retained one receipt and one wake, both
matching the original ID. This one successful guest-wide flush cannot
establish transaction ordering, client-specific error handling or power-loss
safety. Keep PGlite spending and approval authority blocked.

## Opt-in journal drill

Run `python3 -B boot.py --sysroot "$stage/sys" --engine journal-dir`.
This single-controller exercise packages the actual [journal authority](../journal/authority.ts)
and [standalone ledger](../../../../../scripts/standalone-workspace-ledger.ts)
without modifying either. The guest mounts its own disposable ext4 volume
at `/tmp` so the journal’s private fixture rules still apply. The default
five profiles continue to use the original SQL harness.

1. A dedicated bootstrap boot provisions the empty ledger and cleanly
   unmounts it. Only this boot may provision.
2. A new boot opens the journal with `directorySync: true`. It reserves
   `op-1` with intent `reserve-1` and reports the actual returned entry.
   The outside observer terminates QEMU on the complete ACK as above.
3. The recovery boot calls `events()` and `lookup("op-1")` **before** any
   retry. A missing entry cannot be repaired by replay. For an intact
   entry, the same request must return the original hold. A different
   intent must conflict. The host compares both event lists, the lookup
   and the retry result with the exact outside ACK. It requires a single
   matching `receipt-1`, `wake-1` and held state throughout.

A random per-trial nonce identifies the private ledger directory and all
three serial messages. Only stored entries count as recovery evidence.
The drill bypasses projection rebuild, real payments and production APIs.

On 2026-12-13, all three local trials on independent disposable disks
passed. Each recovered the one acknowledged receipt and wake before
replay, returned the exact entry on retry, rejected the conflicting
intent and retained one hold afterward. Three successful guest resets
do not establish host power-loss durability or authorize a cutover.

## Opt-in controller recovery

Run `python3 -B boot.py --sysroot "$stage/sys" --engine journal-owner`.
Only this profile adds the [controller](../journal/controller.ts) and the
host’s trusted `/usr/bin/flock` from Debian util-linux (2.41.5-0+deb13u1)
with its `ldd` dependencies to the guest. Use the same staging steps above.

The same three boots use the controller to provision, reserve and recover.
The outside observer keeps the writer’s generation from the ACK in memory.
It passes that value to the new guest over serial with echo disabled.
Neither generation appears in the JSON report.

A pass requires all the journal checks above, a fresh controller generation
and rejection of a valid second request (`op-2`, `reserve-2`) made with
the previous generation. The final event list must still contain only the
first hold and its receipt and wake. This tests a stale request after guest
loss on one disk. It cannot establish fencing across hosts or restored copies.

On 2026-12-13, three independent local trials on fresh disposable disks
passed on the working tree based on `a7180a8`. Each write boot ended in
SIGKILL after the outside observer received the complete ACK. Each recovery
boot found the one acknowledged receipt and wake before retry, returned the
identical hold on replay and refused a changed intent. All three reported
`freshGeneration: true` and `staleRejected: true` with no second hold.
Guest resets leave the host page cache intact. Keep live authority unchanged.
