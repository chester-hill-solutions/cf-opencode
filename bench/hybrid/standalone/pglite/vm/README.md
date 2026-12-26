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

## CI production-ledger profile on Ubuntu 24.04

`python3 -B boot.py --sysroot "$stage/sys" --engine ledger-barrier` runs the
same three-boot oracle as `journal-dir` but passes `directorySync: false` to
the prototype journal barrier, so only the checked directory barrier inside
[the production standalone ledger](../../../../../scripts/standalone-workspace-ledger.ts)
protects provisioning and each acknowledged transaction.

`stage-ubuntu.sh` selects the pinned Debian package set from the host
architecture: `x86_64` uses the amd64 cloud kernel with `dmsetup` and
`libdevmapper`; `aarch64` uses the arm64 cloud kernel with the matching
arm64 packages. Every package is SHA-256 verified. The bounded
`guest-reset` CI job on `ubuntu-24.04` installs host QEMU (`qemu-system-x86`),
BusyBox, cpio and e2fsprogs from apt, stages with `stage-ubuntu.sh`, then
runs three fresh-ext4 abrupt resets of `ledger-barrier`, one bounded
`ledger-faults` profile, one bounded `ledger-eio` block-device EIO profile
(both below), and one `sqlite-full` negative control that must fail. It
uses Bun 1.4.5 and QEMU TCG without KVM, with no timeout changes. This is
one virtualized guest-reset configuration on one runner, not physical
power-loss, host-crash, target hardware cache loss or cross-host proof.

## CI arm64 production-ledger profile on Ubuntu 24.04 arm64

The separate `guest-reset-arm64` CI job runs on GitHub-hosted
`ubuntu-24.04-arm` (available for this public repository) and installs
bounded apt packages (`qemu-system-arm`, which provides
`qemu-system-aarch64`, BusyBox, cpio, e2fsprogs, xz-utils and curl). It
stages the SHA-256-pinned Debian 13 `linux-image-6.12.117+deb13-cloud-arm64`,
`dmsetup` 1.02.205-2 and `libdevmapper` arm64 packages with
`stage-ubuntu.sh`, uses Bun 1.4.5 for Linux arm64, and runs the same
three `ledger-barrier` resets, `ledger-faults`, `ledger-eio` and
`sqlite-full` negative control under QEMU TCG without KVM. The job timeout
is 30 minutes and the step timeout is 25 minutes. JSONL evidence and
control stderr are uploaded as `guest-reset-arm64-evidence`.

On the `virt` machine the harness boots the arm64 kernel with
`console=ttyAMA0` and attaches the single ext4 disk explicitly as
`virtio-blk-pci` (`if=none` plus `-device virtio-blk-pci`), rather than
`if=virtio`: on arm64 `virt`, `if=virtio` selects `virtio-mmio`, whose
module is not staged, while this kernel has built-in `virtio_pci` and the
initramfs loads only `virtio_blk`. The pinned arm64 kernel package contains
`virtio_blk.ko.xz`, `dm-mod.ko.xz` and `dm-flakey.ko.xz` with the same
module paths and dependencies as amd64; `dmsetup` requires glibc 2.38,
satisfied by Ubuntu 24.04 (glibc 2.39). The guest-fault and device-mapper
oracles are unchanged from x86_64. Hosted arm64 execution is pending; this
macOS host has no arm64 QEMU and does not claim arm64 guest-reset proof.

## Guest fault profile on a small ext4 disk (`ledger-faults`)

`python3 -B boot.py --sysroot "$stage/sys" --engine ledger-faults` drives
the production [standalone ledger](../../../../../scripts/standalone-workspace-ledger.ts)
directly across seven abrupt QEMU resets on one fresh 32 MiB ext4 disk
(`mkfs.ext4 -m 0`, `cache=writeback`). The guest script installs test-only
module hooks from the ledger seam; no environment switch or simulated errno
is used.

1. `seed`: provision the private ledger, commit the synthetic `op-1`
   receipt/wake pair through the production directory barrier, emit `ACK`,
   then let the observer kill QEMU.
2. `enospc`: open the ledger and fill the ext4 filesystem with bounded
   writes and fsyncs until the Linux kernel returns `ENOSPC`. Attempt an
   `op-2` transaction twice on the same handle. Both must fail with SQLite's
   typed `SQLITE_FULL` diagnostic; no ACK is emitted. Production rolls back
   the pre-commit failure without poisoning the handle (matching the barrier
   tests), and the observer kills QEMU on `FAULT`.
3. `read-enospc`: a fresh kernel unlinks the filler, reopens the ledger and
   must read exactly the acknowledged `op-1` pair with no `op-2` key or
   half pair. Same-key replay of `op-1` must preserve state and row count.
4. `kill`: after opening the ledger, the test-only `beforeDirectorySync`
   hook stops the process after SQLite `COMMIT` but before the production
   directory fsync. The guest emits `PENDING`; the observer kills QEMU
   without any ACK.
5. `read-kill`: a fresh kernel opens the ledger and requires `op-1` exactly
   plus `op-3` either as an exact receipt/wake pair or completely absent,
   never a half pair. Present pairs replay without duplicates.
6. `poison`: a healthy handle is closed and must refuse reuse. A new handle
   uses the test-only `beforeDirectoryOpen` hook to change the private state
   directory mode after SQLite `COMMIT`; the production identity check fails
   with typed `STANDALONE_LEDGER_COMMIT_UNCERTAIN`, poisons and closes the
   handle. A queued transaction and a later transaction both refuse without
   running callbacks. The mode is restored and the handle closed before the
   observer kills QEMU on `POISON`. This is an injected post-commit barrier
   identity fault, not real ENOSPC or EIO.
7. `read-poison`: a fresh kernel reopens the ledger with integrity
   validation. `op-1` must be exact, the `op-3` outcome must match
   `read-kill`, `op-4` must be a complete pair or absent (the barrier never
   completed and no ACK was emitted), and queued/later keys must be absent.
   Complete pairs replay without duplicates.

The outside oracle emits JSON lines for each phase and a final `PASS` or
`FAIL`. Every boot is a fresh kernel with a single ext4 disk; killing QEMU
discards guest kernel and page cache while host page cache survives
(`cache=writeback`). This is not physical power loss or host-crash proof.

### Real EIO boundary

The `ledger-faults` profile above still uses a post-commit directory
identity fault for poisoning, not EIO. The pinned Debian cloud kernel
package lists `dm-mod.ko.xz` and `dm-flakey.ko.xz` (and no
`dm-error.ko.xz`). The separate `ledger-eio` profile below stages those
modules and a pinned Debian `dmsetup`/`libdevmapper` userland so real
kernel block-device EIO is exercised without any errno mock.

## Guest block-device EIO profile (`ledger-eio`)

`python3 -B boot.py --sysroot "$stage/sys" --engine ledger-eio` drives the
production [standalone ledger](../../../../../scripts/standalone-workspace-ledger.ts)
across seven abrupt QEMU resets on one fresh 32 MiB ext4 disk
(`mkfs.ext4 -m 0`, `cache=writeback`). The guest loads `dm-mod.ko`,
`dm-flakey.ko` and the SHA-256-pinned Debian `dmsetup` 1.02.205-2 with
its ldd libraries, maps `/dev/vda` through device-mapper and mounts the
mapped ext4 volume. The error table is
`0 <sectors> flakey /dev/vda 0 0 1 1 error_writes`: every write bio fails
with kernel EIO while reads continue. No simulated errno is used, and
`pack.sh` fails fast if `ldd` reports an unresolved `dmsetup` dependency.

1. `seed`: map the fresh ext4 disk with a healthy linear table, provision
   the private ledger, commit the synthetic `op-1` pair through the
   production directory barrier, emit `ACK`, then let the observer kill
   QEMU.
2. `precommit`: open the ledger, verify the baseline, stage the inactive
   dm-flakey `error_writes` table with `dmsetup reload`, then activate it
   with `dmsetup suspend --nolockfs --noflush` and `resume`; attempt an `op-2` transaction
   twice on the same handle with no test hooks. Both callbacks must run and
   fail with typed SQLite `SQLITE_IOERR*` and `disk I/O error`; no ACK is
   emitted. Production rolls back the pre-commit failure without poisoning;
   the observer kills QEMU on `FAULT`.
3. `read-precommit`: a fresh kernel opens the ledger through a healthy
   linear table and must read exactly the acknowledged `op-1` pair, with no
   `op-2` key, half pair or duplicate after replay.
4. `barrier`: open the ledger and stage the inactive error table with
   `dmsetup reload` before the transaction; the test-only
   `beforeDirectorySync` hook only calls `activateErrorTable()` (suspend
   with `--nolockfs --noflush` and resume) to switch to `error_writes`
   after SQLite `COMMIT` and before the production directory fsync. The
   real kernel `EIO` from that fsync must surface as
   typed `STANDALONE_LEDGER_COMMIT_UNCERTAIN` with cause code `EIO`;
   the handle is poisoned and closes, queued and later transactions refuse
   without running callbacks, and no ACK is emitted. The observer kills QEMU
   on `POISON`.
5. `read-barrier`: a fresh kernel reopens the ledger and requires exact
   `op-1`, `op-3` either as a complete receipt/wake pair or completely
   absent (never half), no queued/later keys, and no-duplicate replay.
6. `fresh`: reopen, commit a new `op-4` receipt and wake, and reset on ACK.
   The host compares the pre-write state with the previous observation.
7. `read-fresh`: require that exact state plus both new records before replay.

The final JSON row records the exact checks and whether the uncertain
post-commit pair was present or absent. The hook only isolates the
post-COMMIT fsync phase; the EIO itself comes from the Linux kernel block
layer. This proves bounded guest ext4/device-mapper EIO behavior on one
kernel/QEMU combination, not physical power loss, host-crash, target
hardware cache loss or cross-platform storage safety.

## Opt-in controller recovery

Run `python3 -B boot.py --sysroot "$stage/sys" --engine journal-owner`.
Among the reset profiles, only this one adds the [controller](../journal/controller.ts) and the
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

## Encrypted restore between guests

**Keep dispatch disabled. Never resubmit to repair a gap.** Use the trusted
Debian sysroot above, Bun 1.4.5 and `/usr/bin/flock`. This separate drill
uses no PGlite package or customer data. Run from this directory.

```sh
python3 -B -m unittest discover
python3 -B transfer.py --sysroot "$stage/sys"
```

The fast tests run without booting a guest. The opt-in [observer](transfer.py)
boots two source guests and nine fresh target guests sequentially under
QEMU TCG. Allow several minutes. The serial deadline is 120 seconds per
boot. Stdout carries JSON lines and stderr gives operator guidance. Exit
zero requires both recoveries and all seven expected refusals. A partial run
establishes no pass. Check the trusted boot inputs and the indicated stage.

1. The observer requests a separate run for each backup. The [writer](transfer.ts)
   uses the fenced controller and reports each acknowledged operation over
   serial. It closes the journal after op-2, reads the image, encrypts it
   with a fresh AES-256-GCM key and flushes separate bounded archive and
   key devices. Only the stale trial acknowledges op-3 after that cutoff.
2. The observer waits for shutdown, reads the two frames, then discards the
   source disk and all of its devices. It checks exact receipt and wake IDs,
   archive length and digest. It builds receipts from the observed replies,
   adds a synthetic external resolution for op-2 in the stale trial and
   creates a detached reference with the run ID and receipt digest.
3. Each target boots a new kernel instance with a fresh empty ext4 disk
   and read-only copies of the archive, key, receipts and reference on
   separate virtio devices. Device labels keep missing inputs distinct.
   There is no network, shared mount or attached source disk. The observer
   supplies the desired run ID independently of those inputs. The guest
   checks it before [verification and inspection](../restore/README.md).
   It never retries, settles, releases a hold or dispatches. Every target
   disk is removed after the trial.

| Trial | Required result and safe next step |
| --- | --- |
| Complete | Both pairs present. Hold both until independent outcomes are known. |
| Stale | Keep op-1 held, verify the reported external resolution of op-2 and find a newer backup for missing op-3. |
| Missing or wrong key | Refuse recovery. Obtain the matching key separately. |
| Modified archive | Obtain a verified encrypted copy. |
| Missing or swapped receipts, wrong reference pin | Verify the independent observer records for this run. |
| Entire earlier valid set substituted | Refuse the wrong run even when the archive, key, reference and receipts agree with each other. |

The host measures `startupMs` from the start of target staging through the
guest ready event before reading inputs. `targetMs` includes startup,
verification, shutdown and removal of the disposable disk. Guest
`recoveryMs` covers plaintext verification, copying, two controller
inspections and the final digest check. It excludes decryption and cleanup.
`laterAckAfterCloseMs` measures the observer's interval from the sealed
backup event **after** both device flushes to receipt of the later ACK.
It cannot date the original snapshot precisely. Guest wall clocks are
independent, so no cross-guest backup age is reported.

One physical machine and one trusted orchestrator control both the observer
and the key transfer. This demonstrates neither independent custody nor
physical host loss, a recovery time or point objective, or authority to
migrate spending decisions. The separate controller reset regression on
2026-12-14 recovered the original pair after an acknowledged write and
SIGKILL, then refused the stale owner.

### Transfer observations on 2026-12-14

One independent run on the working tree based on `7964ac0` completed
all 11 boots and exited zero. All seven negative trials refused recovery,
including the substitution of the entire valid earlier set. The host
observed the third ACK 58.151 ms after the stale backup's sealed event.
The stale copy lacked that acknowledged pair. Dispatch remained disabled.

| Trial | Restored / acknowledged pairs | startupMs | recoveryMs | targetMs |
| --- | --- | ---: | ---: | ---: |
| Complete | 2 / 2 | 7070.798 | 473.968 | 7858.366 |
| Stale | 2 / 3 | 7676.441 | 364.867 | 8294.459 |
