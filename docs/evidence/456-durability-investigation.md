# #456 · Durability boundary investigation, 2026-12-17

**Blocked for authority · investigation only.** Base `044e538` on branch
`investigation/456-durability`. No storage authority, runtime behavior,
defaults, schema or production data were changed. Current spending, approvals
and durable jobs remain on the existing store. #457 stays gated.

## Store decision · 2026-12-22

The product owner selected the checked SQLite journal with explicit directory
sync as the standalone authoritative store, adopting option 1 from the
recommendation below. This is a store choice, not an authority transfer: #456
remains negative until acknowledged state/wake pairs survive physical disk loss
and an independent restore on matched target hardware. PGlite remains a
fixture and negative control; PostgreSQL stays deferred unless SQLite fails
qualification.

## Scope and host

- Host: macOS 27.2.1 arm64 (Darwin 27.2.0), Bun 1.4.4, SQLite 3.54.0,
  PGlite 0.6.3 from the frozen lockfile cache.
- Target fixture: Linux x64, Bun 1.4.5, ext4 guest/volume. This host has no
  `qemu-system-x86_64`, no Linux guest sysroot, no `strace`, no running
  Docker daemon and no passwordless root. The abrupt-reset VM and Docker
  capacity probes were therefore **not rerun**. Their checked-in evidence
  ([standalone README](../../bench/hybrid/standalone/pglite/README.md),
  [VM harness](../../bench/hybrid/standalone/pglite/vm/README.md),
  [capacity probes](../../bench/hybrid/standalone/pglite/volume/README.md))
  remains the Linux guest/volume record; the guest engine profiles have not
  changed since `25a1c9e`, and `boot.py` added journal-owner orchestration in
  `3b606cf`.
- Only disposable temporary directories and synthetic receipt/wake pairs were
  used. No raw traces, private paths, credentials or customer data are included.

## Existing guest-reset result (checked-in evidence, not rerun here)

The Linux QEMU observer recorded an outside ACK after each guest's own
acknowledgement, killed only the QEMU process, then rebooted a reader from the
same ext4 disk (`cache=writeback`). On 2026-12-13 one trial per profile gave:

| Profile | Receipts | Wakes | Result |
| --- | ---: | ---: | --- |
| `pg-default` | 0 | 0 | FAIL |
| `pg-fsync` | 0 | 0 | FAIL |
| `sqlite-full` | 0 | 0 | FAIL |
| `sqlite-extra` | 1 | 1 | PASS |
| `sqlite-dir` | 1 | 1 | PASS |
| `pg-syncfs` (diagnostic) | 1 | 1 | PASS in one run |

The [journal prototype](../../bench/hybrid/standalone/pglite/journal/authority.ts)
with checked directory sync passed three independent ext4 guest resets
(`journal-dir`) and three controller resets (`journal-owner`), including
exact recovery before replay, rejection of conflicting intent and rejection of
a stale generation. That is still one physical host and one custodian.

## Local reproduction on current main

### Commands and results

Install the frozen PGlite package from the shared Bun cache, then run the
isolated local diagnostic and focused tests:

```sh
(cd bench/hybrid/standalone/pglite && bun install --offline --frozen-lockfile --ignore-scripts)
bun --no-env-file --no-install bench/hybrid/storage/durability-boundary.mjs
bun --no-env-file --no-install test tests/standalone-workspace-ledger.test.ts
bun --no-env-file --no-install test bench/hybrid/standalone/pglite/commit-pair.test.ts
bun --no-env-file --no-install test bench/hybrid/standalone/pglite/owner.test.ts
bun --no-env-file --no-install test bench/hybrid/standalone/pglite/journal/journal.test.ts
bun --no-env-file --no-install test bench/hybrid/standalone/pglite/journal/controller.test.ts
(cd bench/hybrid/standalone/pglite/vm && python3 -B -m unittest discover)
```

Observed locally:

| Check | Result |
| --- | --- |
| `tests/standalone-workspace-ledger.test.ts` | 9 pass, 0 fail |
| `commit-pair.test.ts` | 4 pass, 1 skip (Linux-only NodeFS restart) |
| `owner.test.ts` | 0 pass, 1 skip (Linux `flock`) |
| `journal.test.ts` | 4 pass, 8 fail |
| `journal/controller.test.ts` | 0 pass, 8 fail |
| VM Python observer unit tests | 17 pass |
| `durability-boundary.mjs` | completed; both PGlite modes zero DB syncs |

The eight `journal.test.ts` failures are a Darwin fixture-path mismatch, not
storage behavior: the test creates `/tmp/port-journal-...` but the child's
`process.cwd()` resolves the `/tmp` symlink to `/private/tmp/...`, which
`verifyFixture` rejects with `Expected a disposable fixture`. The controller
tests fail immediately with `ENOENT: /usr/bin/flock`. Both are Linux-only
fixture assumptions; Linux evidence is in the checked-in PR/VM record. Local
process-restart tests still pass, which does not contradict guest-reset loss:
the host page cache survives a process kill.

### PGlite NodeFS boundary on current main

[durability-boundary.mjs](../../bench/hybrid/storage/durability-boundary.mjs)
wraps Node fs calls before importing PGlite 0.6.3, so it records the
filesystem boundary without `strace`. Both modes used
`relaxedDurability: false`; `fsync-on` removed `-F` from
`PGlite.defaultStartParams`.

| Mode | PostgreSQL settings | `NODEFS.stream_ops.fsync` | Commit syncs | Checkpoint syncs | Close syncs | Control fsync |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| `default` | `fsync=off`, `synchronous_commit=on`, `full_page_writes=on` | `undefined` | 0 | 0 | 0 | 1 |
| `fsync-on` | `fsync=on`, `synchronous_commit=on`, `full_page_writes=on` | `undefined` | 0 | 0 | 0 | 1 |

The recorded transaction boundary had 9 Node fs operations
(`open`/`write`/`close`), zero `fsync`/`fdatasync`, and the positive
control file fsync was observed. The packaged source agrees:
`EmscriptenBuiltinFilesystem.syncToFs()` is empty
(`src/fs/base.ts:62` in locked PGlite 0.6.3), NodeFS inherits it and its
`stream_ops` list has no `fsync`; Emscripten's
`___syscall_fdatasync` validates the descriptor and returns success.

### SQLite ordering on current main

Bun's native SQLite is not visible to Node fs wrappers, so the ordering below
was recorded on macOS with a temporary `DYLD_INTERPOSE` tracer over
`fsync/fdatasync/unlink/rename` (the same ordering is documented for Linux
`strace` in the [journal README](../../bench/hybrid/standalone/pglite/README.md)).
Only synthetic temp databases were used.

`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;` before ACK:

```text
fsync ledger.db-journal
fsync <directory>
fsync ledger.db-journal
fsync ledger.db
unlink ledger.db-journal
ACK
```

`synchronous=EXTRA` adds one operation after the unlink and before ACK:
`fsync <directory>`. `synchronous=FULL` plus an explicit controller
`fsync(<directory>)` after commit to ACK has the same final barrier.
In WAL mode with `synchronous=FULL`, the first commit on a reopened
connection emitted `fsync <directory>` then `fsync ledger.db-wal` before ACK;
later commits emitted only `fsync ledger.db-wal`. In this Bun 1.4.4 observation
`PRAGMA wal_checkpoint(TRUNCATE)` logged no sync and reported 0 frames; WAL
checkpoint behavior is not qualified by this diagnostic.

The clean-reopen matrix in `durability-boundary.mjs` preserved the synthetic
pair for every DELETE/WAL profile (all clean reopens pass; this tests
visibility, not reset durability). At ACK, DELETE profiles had only
`ledger.db`; WAL profiles also had `ledger.db-shm` and `ledger.db-wal`.

## Root-cause classification

| Observation | What is lost on abrupt guest reset | Mechanism | Classification |
| --- | --- | --- | --- |
| PGlite 0.6.3 NodeFS, default and `fsync=on` | Both receipt and wake (0/0) | PostgreSQL `fsync=on` toggles WAL sync logic but NodeFS has no `fsync` hook and `syncToFs` is empty; writes only reach guest page cache. ACK returns after COMMIT with no host/guest flush after the write. | VFS integration gap plus acknowledgement timing; `fsync=on` is misleading, not a working durability setting. |
| SQLite DELETE/FULL | Both receipt and wake (0/0) | Journal and database pages are fsynced, then journal is unlinked; FULL returns without a post-unlink directory fsync. Guest reset can leave directory state where recovery still sees/uses the rollback journal and undoes the committed pair. | DB configuration/acknowledgement timing at the directory-metadata boundary. |
| SQLite DELETE/EXTRA or FULL + checked dir fsync | None in tested VM/journal trials | Explicit directory fsync after unlink persists the directory state before ACK. | Candidate remediation, still needs repeated target-storage/error tests. |
| Guest-reset model itself | N/A | QEMU killed after complete external ACK; guest kernel and page cache are lost, host page cache survives (`cache=writeback`). | Valid guest-reset/process-isolation test, not host crash or physical power-loss proof. |

The ACK is not being sent before the database call returns: `guest.ts` writes
ACK after `db.exec(COMMIT)` / the SQLite commit returns, and the observer
waits for that serial line before killing QEMU. The bug is that the return
boundary is earlier than the durable boundary on these two paths. Process-kill
tests pass because the host kernel/page cache remains alive. On macOS,
`fsync` is also not a hardware drive-cache flush guarantee; local observations
do not establish machine-loss safety.

## Remediation options and trade-offs

Ranked for a single-host, embedded standalone controller. None is authority
promotion and none changes current storage in this investigation.

1. **SQLite DELETE/FULL + checked directory fsync before ACK (recommended next
   qualification).** Reuse the [journal prototype](../../bench/hybrid/standalone/pglite/journal/authority.ts):
   keep `journal_mode=DELETE`, `synchronous=FULL`, open the private state
   directory with `O_RDONLY|O_DIRECTORY|O_NOFOLLOW`, verify device/inode/uid/mode,
   `fsync` the directory after every commit and after provisioning before
   returning or acknowledging. Integrate the barrier inside the serialized
   transaction path in [the ledger](../../scripts/standalone-workspace-ledger.ts),
   not only around callers, so a queued transaction cannot start before the
   previous barrier completes. On any directory fsync failure, keep the
   original error, poison the handle, refuse further reads/writes and require
   reopening/reconciling the original operation key; never retry automatically.
   - Guarantee: acknowledged mutation survives guest reset on tested ext4 when
     SQLite file fsyncs and the post-unlink directory fsync succeed.
   - Cannot guarantee: physical device/power loss, arbitrary filesystem cache
     behavior, host disk loss, multi-host failover, or a second writer outside
     the local advisory fence.
   - Fit: portable Linux x64 embedded host; no service dependency.
   - Evidence: passes existing guest-reset journal trials and performance
     sample (2.557 ms median per hold across ten synthetic holds vs 686.30 ms
     per verified PGlite snapshot). Effort S–M; risk M (real error/uncertainty semantics and
     production integration are not yet qualified).
   - Required tests: repeat VM resets on current base; ENOSPC and injected dir
     fsync error before/after commit; kill between commit and dir fsync; stale
     generation; corrupt directory/sidecar; backup/restore reconciliation;
     unchanged current store authority until all pass.

2. **SQLite DELETE/EXTRA (fallback/control).** One additional pragma makes
   SQLite itself sync the directory after journal unlink (trace above; one VM
   trial passed). Effort XS; risk M: it relies on SQLite internals instead of a
   checked, identity-verified barrier, and error propagation/handle poisoning
   after a directory sync failure still needs proof. Useful as a positive
   control alongside FULL as the negative control.

3. **SQLite WAL + FULL/EXTRA with one owner and checkpoint discipline.**
   Trace shows per-commit WAL fsync and directory sync when the WAL is created.
   Effort M; risk M–H: adds `-wal`/`-shm` sidecars, changes the ledger's
   explicit DELETE-only validation, and requires WAL creation/deletion,
   checkpoint/truncate, full-volume and restore qualification. The current
   checkpoint observation was incomplete, so do not select this before option
   1/2.

4. **Separate durable intent/witness log using temp file + fsync + rename +
   directory fsync** (reuse the existing pattern in
   [managed-stow-authority.ts](../../scripts/managed-stow-authority.ts) and
   [snapshot store](../../bench/hybrid/standalone/pglite/snapshot/store.ts)).
   Could preserve an independent record when a DB commit is uncertain or a DB
   file is damaged. Effort M–H; risk M–H: creates two authorities unless one
   is explicitly subordinate, needs bounded compaction/replay, crash-safe
   publication and reconciliation. Same filesystem/device still requires its
   own directory/file barriers. Not needed for the minimal single-DB path if
   option 1 is qualified.

5. **Real PostgreSQL service behind the same ledger port, with
   `fsync=on`, `synchronous_commit=on`, `full_page_writes=on`.** Real OS WAL
   fsyncs instead of the WASM/NodeFS stub; could support supported PostgreSQL
   service operations. Effort L; risk M–H: daemon supervision, initdb, auth,
   socket/network isolation, packaging/upgrades, backup/restore and WAL
   retention on the standalone host; still needs the same guest-reset, ENOSPC,
   corruption and independent-host restore matrix. Consider only if a service
   is acceptable or embedded SQLite qualification fails.

6. **Patch/upgrade PGlite NodeFS (or verify an upstream fix) only as a
   rebuildable projection, not authority.** Would need real file fsync,
   directory fsync for create/rename/unlink, error propagation, and
   regression tests on the pinned release; upstream issue/thread must be
   rechecked. Effort M–H; risk H due dependency maintenance and VFS surface.
   Full verified PGlite snapshot per operation preserves a single authority
   but is measured at ~686 ms / ~448 MB retained for ten synthetic pairs; keep
   snapshots for periodic backup research.

7. **Guest-reset and target-storage acceptance (required gate, not a storage
   fix).** Re-run the Linux x64 harness on current base with Bun 1.4.5 and
   multiple independent ext4 disks/timings, add target device/cache mode and
   physical power-loss qualification separately, and test arm64 separately.
   Keep `pg-default`, `pg-fsync` and `sqlite-full` as negative controls.

## What can be proven on this host vs Linux/target

- **Proven locally on Darwin:** PGlite 0.6.3 NodeFS emits no database
  fsync/fdatasync during commit/checkpoint/close even when PostgreSQL reports
  `fsync=on`; the positive control fsync is observed. Bun SQLite DELETE/FULL
  orders journal/db fsyncs then unlink without a post-unlink directory fsync;
  EXTRA and an explicit directory fsync add that barrier. Clean reopen tests
  pass and local ledger tests pass.
- **Not proven locally:** abrupt guest-reset loss on current base (no Linux
  QEMU), filesystem journal/directory recovery semantics under reset, Linux
  `flock` controller behavior, ENOSPC directory behavior, physical storage or
  power-loss safety, and arm64/other CPU support. Local Bun is 1.4.4, not the
  1.4.5 target; macOS fsync is not a drive-cache barrier proof. No hosted CI,
  deployment or production verification was run.

## Next experiment

1. On Linux x64 with Bun 1.4.5 and the Debian QEMU sysroot, rerun the abrupt
   reset harness on base `044e538` (or its successor) with multiple independent
   fresh ext4 disks per profile, including `sqlite-full` and PGlite negative
   controls and the `journal-dir` / `journal-owner` profiles. Require exactly
   one matching receipt and wake before any retry for every acknowledged reset;
   keep failure logs.
2. Add a production-ledger qualification (still not authority promotion) for
   the checked directory barrier: provisioning directory sync, barrier inside
   the serialized queue, injected EIO/ENOSPC before and after commit, kill
   between commit and directory sync, poisoned-handle refusal, reopen
   reconciliation of the original key, and backup/restore with an unresolved
   hold.
3. Only after that proof, and after target physical storage/backup acceptance,
   may the roadmap consider an authority gate change. Until then, keep the
   current store authoritative, PGlite as derived/rebuildable only and #457
   gated.

## Linux CI guest-reset qualification added on 2026-12-17 (hosted run pending)

**Scope:** branch `delivery/456-reset-ci` on base `5ab1a62`. No runtime,
authority, schema, default, roadmap gate or hosted CI result changed. This
section records the checked-in CI capability and local checks only; the new
job has **not** run on GitHub-hosted CI yet.

### What was added

- `boot.py --engine ledger-barrier` packages the production
  [standalone ledger](../../scripts/standalone-workspace-ledger.ts) and the
  bounded journal fixture with `directorySync: false` on the prototype
  journal barrier. Its three fresh-ext4 boots (bootstrap, acknowledged write
  then SIGKILL, pre-replay recovery) therefore exercise only the checked
  directory barrier in the production ledger for provisioning and each
  committed transaction. It uses the same exact ACK/lookup/conflict/replay
  oracle as `journal-dir`.
- `vm/stage-ubuntu.sh` stages the Debian 13 cloud kernel
  `linux-image-6.12.117+deb13-cloud-amd64=6.12.117-1` from a pinned URL with
  SHA-256 `e9893e5295d0549b8852611f12a4b8b5f6cc4b8128dcc2086b9847793b904ab7`
  (34.7 MB) and links Ubuntu 24.04 apt-provided QEMU, BusyBox, cpio, e2fsprogs
  and mke2fs configuration. It requires no KVM, root guest mounts or host
  container daemon.
- `.github/workflows/ci.yml` adds job `guest-reset` on `ubuntu-24.04`
  (job timeout 20 minutes, step timeout 15 minutes). It installs only bounded
  apt host packages (qemu-system-x86, busybox-static, cpio, e2fsprogs,
  xz-utils, ca-certificates, curl), uses Bun 1.4.5 and QEMU TCG, requires
  three separate fresh-ext4 resets of `ledger-barrier` to exit zero with the
  exact acknowledged receipt and wake recovered before replay, then runs
  `sqlite-full` (SQLite DELETE/FULL without directory sync) as a negative
  control that must exit 1 with status FAIL and not the exact pair. Serial
  JSON evidence and control stderr are uploaded as the `guest-reset-evidence`
  artifact; the staging directory and QEMU temporary disks are removed on
  teardown. No PGlite npm install is needed for these two profiles because
  PGlite is imported only by the PostgreSQL fixture profiles.

### Local checks on Darwin (not guest-reset proof)

```sh
python3 -B -m unittest discover -s bench/hybrid/standalone/pglite/vm
bun --no-env-file --no-install test tests/standalone-workspace-ledger.test.ts tests/standalone-workspace-ledger-barrier.test.ts
bun --no-env-file --no-install test tests/work-register.test.ts
bash -n bench/hybrid/standalone/pglite/vm/stage-ubuntu.sh bench/hybrid/standalone/pglite/vm/pack.sh
```

Environment: macOS arm64, Bun 1.4.4, Python 3.15.2. No QEMU or Linux guest is
available on this host, so `ledger-barrier` and the `sqlite-full` control
were not executed here. Local results: 18 VM observer unit tests passed; 22
focused Bun tests across standalone ledger, ledger barrier and work register
passed (1889 assertions); shell and Python syntax checks passed; workflow YAML
parsed with four jobs (`check`, `guest-reset`, `container-smoke`,
`container-handoff`).

### What remains unproven

- Hosted CI execution and the artifact result for the three
  `ledger-barrier` resets and the `sqlite-full` control are pending.
- The CI guest has the pinned Debian 6.12.117 cloud kernel, with host QEMU
  8.2.2 and e2fsprogs supplied by Ubuntu 24.04 apt (unpinned patch releases);
  this is one runner kernel/VFS/host combination, not the Debian 10 QEMU host
  or a physical device.
- Guest reset still discards guest kernel/page cache while host page cache
  survives (`cache=writeback`). Physical power loss, host crash, ENOSPC/EIO
  injection, kill between SQLite commit and the production directory fsync,
  backup/restore with an unresolved hold, arm64 and independent custody
  remain pending. #456 stays a hard authority gate; no cutover is authorized.

## Bounded fault acceptance, 2026-12-18 (local only)

**Scope:** branch `delivery/456-faults` on base `e9ea464` (starting base `ab9d4448`, rebased). This slice adds
test-only fault injection and evidence; it changes no production behavior,
default, schema, roadmap gate or hosted CI result. The existing module-only
barrier seam in [the standalone ledger](../../scripts/standalone-workspace-ledger.ts)
gained a `beforeCommit` hook so a fault can be injected after writes and before
`COMMIT`; there is still no environment switch or production configuration.
#456 remains a hard authority gate and the current store stays authoritative.
The earlier guest-reset evidence remains rehearsal-level only.

### What was added and proved locally

- [Barrier tests](../../tests/standalone-workspace-ledger-barrier.test.ts):
  - Injected `ENOSPC` and `EIO` errors (Node errors carrying the errno code)
    from the test-only `beforeCommit` hook roll back the pending writes,
    call no directory barrier, do not poison the handle, preserve earlier
    rows, allow a later commit, and reopen with `PRAGMA quick_check` = `ok`,
    mode `0600` and no SQLite sidecars.
  - Injected `ENOSPC` and `EIO` errors after SQLite `COMMIT` at directory
    open, pre-sync, sync and close for every transaction produce typed
    `STANDALONE_LEDGER_COMMIT_UNCERTAIN`, preserve the original errno code as
    the cause, poison the handle, refuse queued and later reads/writes without
    running callbacks, run the original callback exactly once (no internal
    retry), never roll back the committed operation, and reopen with the
    committed receipt/wake and existing baseline row readable and integrity
    intact.
  - The same injected codes during provisioning fail closed with a typed
    provisioning uncertainty error; a repeat provision refuses and leaves the
    database bytes unchanged; the database passes `PRAGMA quick_check`.
  - A real child process uses the production ledger and blocks in the
    `beforeDirectorySync` test hook after SQLite `COMMIT`. The parent
    `SIGKILL`s the child before the directory fsync completes and observes no
    acknowledgement file or stdout ACK. Reopening shows the committed baseline,
    operation receipt and wake; re-putting the same key/value preserves the
    original row and leaves the row count unchanged without a duplicate, and the
    database integrity check passes. The production ledger is a key/value store
    with no operation-conflict policy, so this test claims readback and
    no-duplicate behavior only.
- [Custody restore tests](../../bench/hybrid/storage/custody-floor.test.mjs):
  fixture-level reconciliation returns the unresolved held and unknown
  operations exactly, does not report them as acknowledged receipts or
  fabricate receipts, keeps the receipt bound unchanged, writes exactly the
  snapshot objects, leaves restored writer owner and queue empty, and leaves
  the reconciliation and destination unchanged on repeated verification and
  resumed restore with no additional destination writes. The fixture has no
  release or resend API; this establishes returned reconciliation and no-write
  behavior only.

### Simulated faults vs real operating-system faults

The `ENOSPC` and `EIO` cases above inject errno-coded JavaScript errors at the
test-only ledger hooks. They prove the production ledger's error propagation,
poisoning, no-retry/no-rollback and reopen readback state machine. They do
not exercise the Linux kernel, ext4 or SQLite VFS reporting a real capacity or
I/O error, including partial writes or filesystem-specific error timing. The
existing [tmpfs SQLite capacity probe](../../bench/hybrid/standalone/pglite/volume/README.md#sqlite-controller-at-capacity)
(2026-12-13, older base) observed real `SQLITE_FULL` recovery on a Linux tmpfs
fixture, but it was not rerun here and does not qualify the current production
directory barrier.

The kill test is a local process kill between SQLite commit and directory
fsync. It proves no acknowledgement is emitted and local reopen readback and
no-duplicate replay are correct; it does not prove the directory entry
survives guest reset or physical loss, because the host page cache survives a
process kill. The existing
Linux `guest-reset` CI job was not extended in this slice: this host has no
QEMU/Linux sysroot to verify a new guest profile, and adding unexecuted boots
would lengthen the 20-minute job without establishing the missing proof. A
bounded Linux fault profile remains the next step for real kernel/storage
error injection and guest kill windows.

### Local checks on Darwin (not hosted CI, guest reset or physical proof)

Environment: macOS arm64, Bun 1.4.4, Python 3.15.2. Only disposable temporary
directories and synthetic rows were used.

| Check | Result |
| --- | --- |
| `bun --no-env-file --no-install test tests/standalone-workspace-ledger.test.ts` | 9 pass, 0 fail (53 assertions) |
| `bun --no-env-file --no-install test tests/standalone-workspace-ledger-barrier.test.ts` | 27 pass, 0 fail (320 assertions) |
| Combined ledger, barrier and standalone conversation storage | 41 pass, 0 fail (394 assertions) |
| Five-file focused suite (ledger, barrier, backup, custody-floor, custody-floor-cli) | 64 pass, 0 fail (936 assertions) |
| `bun --no-env-file --no-install test bench/hybrid/storage/backup.test.mjs bench/hybrid/storage/custody-floor.test.mjs bench/hybrid/storage/custody-floor-cli.test.mjs bench/hybrid/storage/workspace-check.test.mjs bench/hybrid/storage/workspace-cancel.test.mjs bench/hybrid/storage/workspace-release.test.mjs` | 44 pass, 0 fail (563 assertions) |
| `cd bench/hybrid/standalone/pglite/vm && python3 -B -m unittest discover` | 18 tests OK |
| Scoped ESLint on the three changed source/test files | 0 errors, 0 warnings |
| `bunx tsc -p tsconfig.tests.json --noEmit` | pass |
| `bun run check:lint-ratchet` | pass: 1609 files, 868 existing identities, no new debt |
| `bun run check:strict-types` after generated probes | pass: 189 existing diagnostics, no new debt |
| `bun run check:dry` | pass: 51/30 clones, 433/270 duplicated lines |
| `bun run check:telemetry`, `check:file-size`, `check:config`, `git diff --check` | pass |

The local Darwin `restore/restore.test.ts` remains Linux-only (it requires
`/usr/bin/flock` and fails here with the existing dispatch-disabled guard);
it was not modified by this slice.

### Still pending before any authority transfer

- Real Linux x64 Bun 1.4.5 ext4 guest-reset with the production directory
  barrier and injected kernel/storage `ENOSPC`/`EIO`, plus a kill window
  between SQLite commit and directory fsync across resets.
- Physical storage/power loss and host-crash behavior; local `fsync` ordering
  on macOS is not a device-cache barrier guarantee.
- arm64 target qualification, independent host/custody, backup freshness and
  encrypted restore with independent keys; the synthetic custody fixture is not
  independent custody.
- Hosted CI evidence for this branch. #456 remains a hard gate; no cutover,
  dispatch or authority change is authorized.

## Linux guest fault profile, 2026-12-18 (checked in; hosted pending)

**Scope:** branch `delivery/456-guest-faults` on base
`8d5fde53e409a3716d763c2737afad14bd412616`, rebased onto `974d99d2b88034fb24ff49e63ba9699f4251e8e3`. This slice adds a bounded
Linux x64 guest fault profile to the QEMU abrupt-reset harness and the
existing CI `guest-reset` job. It changes no production ledger behavior,
default, schema, roadmap gate or Cloudflare surface; #456 remains a hard
authority gate and the current store remains authoritative. The new profile
has **not** run in Linux/QEMU on this host; hosted CI evidence is pending.

### What was added

- [`vm/faults.ts`](../../bench/hybrid/standalone/pglite/vm/faults.ts) drives
  the production [standalone ledger](../../scripts/standalone-workspace-ledger.ts)
  directly on one fresh 32 MiB ext4 disk (`mkfs.ext4 -m 0`,
  `cache=writeback`) across seven abrupt QEMU resets. Each boot is a fresh
  guest kernel; the observer kills only the QEMU child on a complete serial
  event, so guest kernel and page cache are lost while host page cache
  survives. No environment switch or simulated errno is used.
- `ledger-faults` profile phases:
  - `seed`: provision the private ledger, commit the synthetic `op-1`
    receipt/wake pair through the production directory barrier, emit `ACK`
    and let the observer kill QEMU.
  - `enospc`: fill the ext4 filesystem with bounded writes and fsyncs until
    the Linux kernel returns `ENOSPC`, then attempt an `op-2` transaction
    twice on the same handle. Both must return SQLite's typed
    `SQLITE_FULL` diagnostic; no ACK is emitted. The production ledger rolls
    back the pre-commit failure without poisoning (matching the existing
    barrier contract), and `FAULT` is followed by a QEMU kill.
  - `read-enospc`: a fresh kernel unlinks only the filler, reopens the
    ledger and must read exactly the acknowledged `op-1` pair with no
    `op-2` key or half pair. Same-key replay preserves state and row count.
  - `kill`: the test-only `beforeDirectorySync` hook stops the guest after
    SQLite `COMMIT` and before the production directory fsync; the guest
    emits `PENDING` and the observer kills QEMU with no ACK.
  - `read-kill`: a fresh kernel requires `op-1` exactly plus `op-3`
    either as an exact receipt/wake pair or completely absent, never a half
    pair. Complete pairs replay without duplicates.
  - `poison`: a healthy closed handle must refuse reuse. A new handle uses
    the test-only `beforeDirectoryOpen` hook to change the private state
    directory mode after SQLite `COMMIT`; the production identity check
    throws typed `STANDALONE_LEDGER_COMMIT_UNCERTAIN`, poisons and closes
    the handle. A queued transaction and a later transaction both refuse
    without running callbacks. This is an injected post-commit barrier
    identity fault, not real ENOSPC or EIO.
  - `read-poison`: a fresh kernel reopens with integrity validation;
    `op-1` exact, the `op-3` outcome consistent with `read-kill`, `op-4`
    complete or absent (the barrier never completed and no ACK was emitted),
    no queued/later keys, and complete-pair replay without duplicates.
- [`vm/boot.py`](../../bench/hybrid/standalone/pglite/vm/boot.py) adds
  `--engine ledger-faults`, event-line parsing, strict per-phase payload
  oracles and final PASS/FAIL reporting. Existing `ledger-barrier` and
  `sqlite-full` paths remain unchanged. [`vm/init`](../../bench/hybrid/standalone/pglite/vm/init)
  and [`vm/pack.sh`](../../bench/hybrid/standalone/pglite/vm/pack.sh) stage
  and mount the fault guest; [`vm/stage-ubuntu.sh`](../../bench/hybrid/standalone/pglite/vm/stage-ubuntu.sh)
  still stages only the SHA-256 pinned Debian kernel.
- [`vm/test_boot.py`](../../bench/hybrid/standalone/pglite/vm/test_boot.py)
  adds deterministic host observer/oracle tests for fault event parsing,
  small-ext4 staging, ENOSPC/kill/poison/readback oracles, seven-boot
  orchestration and unexpected-event failure.
- [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) runs
  `ledger-faults` once after the three `ledger-barrier` trials, validates
  its seven phases and final PASS in JSONL, and preserves
  `ledger-faults.jsonl` in the existing `guest-reset-evidence` artifact.
  The job adds no host packages. Total QEMU boots rise from 11 to 18
  (9 `ledger-barrier` + 7 `ledger-faults` + 2 `sqlite-full`); the existing
  step timeout of 15 minutes and job timeout of 20 minutes are unchanged.

### Exact fault oracle limits

- Real Linux/ext4 ENOSPC surfaces through SQLite as a pre-commit
  `SQLITE_FULL`; the production ledger rolls back and does not poison that
  handle. The profile therefore requires typed `SQLITE_FULL` on both
  attempts, no ACK, absent `op-2` keys after reopen, exact `op-1` readback
  and no-duplicate replay. Poisoned-handle refusal is proven by the separate
  post-commit identity-fault phase, not by claiming ENOSPC poisoned the
  handle.
- The kill phase kills QEMU after SQLite COMMIT and before directory fsync,
  then reboots a fresh kernel. It accepts either a complete `op-3`
  receipt/wake pair or an absent pair; a half pair or receipt-without-wake
  fails. The kill window's completed-ACK replay is covered by `op-1` and
  present-pair replay.
- Neither phase establishes host crash, physical power loss, target storage
  cache behavior or arm64.

### Real EIO boundary

The pinned Debian cloud kernel package file list (checked 2026-12-18)
includes `dm-mod.ko.xz` and `dm-flakey.ko.xz`, and no `dm-error.ko.xz`.
The staged initramfs contains only `virtio_blk.ko.xz`; its userspace is
static BusyBox with no `dmsetup` or device-mapper control, and
`stage-ubuntu.sh` installs no device-mapper userspace package. Real
block-device EIO through device-mapper is therefore not achievable
portably with the currently staged guest/packages. This slice does not fake
errno or label a mock as EIO: real block-device EIO remains an explicit
remaining gap. QEMU block-layer fault injection was not added or qualified.

### Local checks on Darwin (not Linux/QEMU proof, hosted CI pending)

Environment: macOS arm64, Bun 1.4.4, Python 3.15.2. No QEMU or Linux guest
is available on this host, so the `ledger-faults` profile was **not**
executed here; only host Python observer tests, syntax/type checks and
existing host tests ran. The harness enforces Bun 1.4.5 inside the guest.

| Check | Result |
| --- | --- |
| `cd bench/hybrid/standalone/pglite/vm && python3 -B -m unittest discover` | 27 tests OK (9 new fault observer/oracle tests) |
| `bash -n stage-ubuntu.sh pack.sh` and `sh -n init` | pass |
| `python3 -m py_compile boot.py test_boot.py` | pass |
| `bun build bench/hybrid/standalone/pglite/vm/faults.ts --target=bun` | bundled successfully |
| Direct strict `tsc --noEmit` on `vm/faults.ts` and scoped ESLint | pass (0 diagnostics/errors) |
| `bun --no-env-file --no-install test tests/standalone-workspace-ledger.test.ts tests/standalone-workspace-ledger-barrier.test.ts` | 36 pass, 0 fail (373 assertions) |
| `bun test tests/work-register.test.ts` | 5 pass, 0 fail (1913 assertions) |
| `bun run check:dry` | pass, unchanged baseline (51/30 clones, 433/270 duplicated lines) |
| `bun run check:config` | pass |
| `bun run check:lint-ratchet`, `check:file-size`, `check:telemetry` | pass, no new debt or file-size growth |
| `git diff --check` | pass |

### Still pending before any authority transfer

- Hosted `guest-reset` execution and artifact evidence for
  `ledger-faults` on the exact PR head; hosted Linux validation remains
  pending and not claimed here.
- Real block-device/kernel EIO injection and qualification.
- Physical storage/power loss, host-crash behavior, target cache modes,
  arm64, independent host/custody and backup freshness.
- #456 remains a hard authority gate; no cutover, dispatch, production
  default or authority change is authorized.

## Linux guest block-device EIO profile, 2026-12-18 (checked in; hosted pending)

**Scope:** branch `delivery/456-guest-eio` on base `316815bd3638852751893c8580ef8aa520f90dca`, rebased onto `7d514cf922d4fb72ed7e205edc2799abb1cb0964`. This slice adds a bounded real block-device EIO profile to the Linux x64 QEMU abrupt-reset harness and the existing CI `guest-reset` job. It changes no production ledger behavior, default, schema, roadmap gate or Cloudflare surface; #456 remains a hard authority gate and the current store remains authoritative. The profile has **not** run in Linux/QEMU on this macOS host; hosted CI execution and artifact inspection remain pending.

### Feasibility finding

The checked pinned Debian 13 cloud kernel package
(`linux-image-6.12.117+deb13-cloud-amd64=6.12.117-1`, SHA-256
`e9893e5295d0549b8852611f12a4b8b5f6cc4b8128dcc2086b9847793b904ab7`)
contains `kernel/drivers/md/dm-mod.ko.xz` and
`kernel/drivers/md/dm-flakey.ko.xz` (and no `dm-error.ko.xz`).
`dm-mod` has no module dependencies; `dm-flakey` depends only on
`dm-mod`. Debian trixie provides `dmsetup=2:1.02.205-2` and
`libdevmapper1.02.1=2:1.02.205-2`; their package SHA-256 digests are now
verified in `stage-ubuntu.sh` before extraction into the sysroot.
`libdevmapper` links `libselinux`, `libudev` and `libm`; the
standard Ubuntu 24.04 base/QEMU runner closure supplies them, no extra apt
package is added, and `pack.sh` fails fast if `ldd` reports an unresolved
`dmsetup` dependency. Real block-device EIO is therefore achievable in the
guest without mocking errno or adding a host `dmsetup` package.

### What was added

- [`vm/eio.ts`](../../bench/hybrid/standalone/pglite/vm/eio.ts) runs the
  production [standalone ledger](../../scripts/standalone-workspace-ledger.ts)
  on one fresh 32 MiB ext4 disk (`mkfs.ext4 -m 0`, `cache=writeback`)
  across five abrupt QEMU resets. The guest loads `dm-mod.ko`,
  `dm-flakey.ko` and the pinned Debian `dmsetup` userland, maps
  `/dev/vda` through a healthy device-mapper linear table, and mounts the
  mapped ext4 volume. The write-error table is
  `0 <sectors> flakey /dev/vda 0 0 1 1 error_writes`: the Linux kernel
  fails every write bio with EIO while reads continue.
- `ledger-eio` phases:
  - `seed`: provision the private ledger through the production
    directory barrier, commit and acknowledge the synthetic `op-1`
    receipt/wake pair, then let the observer kill QEMU.
  - `precommit`: verify the acknowledged baseline, stage the inactive
    dm-flakey `error_writes` table with `dmsetup reload`, then activate it
    with `dmsetup suspend --nolockfs --noflush` and `resume`; attempt an
    `op-2` transaction twice on the same handle with no test hooks. Both
    callbacks must run
    and both attempts must fail with typed SQLite `SQLITE_IOERR*`
    (disk I/O error), never `SQLITE_FULL` or a simulated uncertain error;
    no ACK is emitted. Production rolls back the pre-commit failure without
    poisoning, and the observer kills QEMU on `FAULT`.
  - `read-precommit`: a fresh kernel mounts a healthy linear table,
    reopens the ledger and must read exactly the acknowledged `op-1` pair
    with no `op-2` key, half pair or duplicate after replay.
  - `barrier`: open the ledger and stage the inactive error table with
    `dmsetup reload` before the transaction; the test-only
    `beforeDirectorySync` hook only calls `activateErrorTable()` (suspend
    with `--nolockfs --noflush` and resume) to switch to `error_writes`
    after SQLite `COMMIT` and before the production directory fsync. The
    hook never throws an EIO or errno; the kernel `fsyncSync` of the
    directory must fail with real `EIO`. The
    production ledger must return typed
    `STANDALONE_LEDGER_COMMIT_UNCERTAIN` with cause code `EIO`, poison
    and close the handle, refuse queued and later transactions without
    running callbacks, and emit no ACK; the observer kills QEMU on
    `POISON`.
  - `read-barrier`: a fresh kernel reopens with integrity validation and
    requires exact `op-1`, `op-3` either as a complete receipt/wake pair
    or completely absent (never half), no queued/later keys and
    no-duplicate replay. The final row records whether the uncertain
    post-commit pair was present or absent.
- [`vm/stage-ubuntu.sh`](../../bench/hybrid/standalone/pglite/vm/stage-ubuntu.sh)
  downloads and SHA-256-verifies the three pinned Debian packages and checks
  the staged `virtio_blk`, `dm-mod` and `dm-flakey` modules plus
  `dmsetup`/`libdevmapper`. [`vm/pack.sh`](../../bench/hybrid/standalone/pglite/vm/pack.sh)
  stages those modules and the `dmsetup` ldd closure into the initramfs;
  [`vm/init`](../../bench/hybrid/standalone/pglite/vm/init) loads the
  device-mapper modules and control node for `ledger-eio` only.
- [`vm/boot.py`](../../bench/hybrid/standalone/pglite/vm/boot.py) adds the
  opt-in `--engine ledger-eio` orchestration, event parsing, strict
  per-phase payload oracles and final PASS/FAIL report.
  [`vm/test_boot.py`](../../bench/hybrid/standalone/pglite/vm/test_boot.py)
  adds eight deterministic host observer/oracle tests for opt-in profile
  parsing, 32 MiB empty-ext4 staging, event checks, SQLite IOERR pre-commit
  assertions, barrier EIO/poison/refusal assertions, complete-or-absent
  readback and five-boot trial orchestration.
- [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) runs
  `ledger-eio` once after `ledger-faults`, validates its five phases and
  exact PASS checks in JSONL, and preserves `ledger-eio.jsonl` in the
  existing `guest-reset-evidence` artifact. Existing `ledger-barrier`,
  `ledger-faults` and `sqlite-full` jobs are unchanged. Total QEMU boots
  rise from 18 to 23; the step timeout of 15 minutes and job timeout of 20
  minutes are unchanged (the current main `guest-reset` job completes in
  under two minutes).

### Exact EIO oracle limits

- No errno mock is used for either EIO phase. The pre-commit phase uses no
  hooks; the post-commit phase's test-only hook only switches the
  device-mapper table so the kernel block layer, not JavaScript, produces
  the `EIO` returned by `fsyncSync`. The oracle requires cause code
  `EIO` and a matching I/O-error message, not a string-only label.
- The pre-commit path does not poison the handle; the profile requires the
  second callback to run and fail again with `SQLITE_IOERR*`. Poisoned
  handle refusal is proved by the post-commit barrier EIO phase with
  queued and later callbacks refused, plus fresh-kernel reopen readback.
- The barrier readback accepts either an exact complete `op-3` pair or
  consistent absence because the barrier failed after SQLite returned
  commit and this is a guest reset, not a host/device power-loss attestation.
  A half pair, queued/later row or duplicate replay fails.
- The profile does not establish physical power loss, host crash, target
  device-cache behavior, cache modes other than `cache=writeback`, other
  filesystems, arm64 or independent custody.

### Local checks on Darwin (not Linux/QEMU proof, hosted CI pending)

Environment: macOS arm64, Bun 1.4.4, Python 3.15.2. No QEMU or Linux guest
is available on this host, so `ledger-eio` was **not** executed here; only
host Python observer tests, syntax/type checks, repository quality checks
and existing host tests ran.

| Check | Result |
| --- | --- |
| `cd bench/hybrid/standalone/pglite/vm && python3 -B -m unittest discover` | 35 tests OK (8 new EIO observer/oracle tests) |
| `bash -n stage-ubuntu.sh pack.sh` and `sh -n init` | pass |
| `python3 -m py_compile boot.py test_boot.py` | pass |
| `bun build bench/hybrid/standalone/pglite/vm/eio.ts --target=bun` | bundled successfully |
| Direct strict `tsc --noEmit` scoped to `vm/eio.ts` | 0 diagnostics in `eio.ts` |
| `bun --no-env-file --no-install test tests/standalone-workspace-ledger.test.ts tests/standalone-workspace-ledger-barrier.test.ts` | 36 pass, 0 fail (373 assertions) |
| `bun --no-env-file --no-install test tests/work-register.test.ts` | 5 pass, 0 fail (1967 assertions) |
| `bun run check:dry` | pass (51/30 clones, 433/270 duplicated lines) |
| `bun run check:config` | pass |
| `bun run check:lint-ratchet` | pass: 1640 files, 868 existing identities, no new debt |
| `bun run check:telemetry` | pass: 8 required spans, 38 lifecycle event names, no Sentry |
| `bun run check:file-size` | pass (4 existing files over 800 lines, no growth) |
| Scoped ESLint on `eio.ts` | pass |
| `git diff --check` | pass |
| Simulated unresolved `ldd` (`libudev.so.1 => not found`) against the exact `pack.sh` `ledger-eio` snippet with fake `ldd` | exits 1, prints `Unresolved dmsetup dependency:` and the unresolved line |

### Still pending before any authority transfer

- Hosted `guest-reset` execution and artifact evidence for `ledger-eio`
  on the exact PR head; hosted Linux validation remains pending and is not
  claimed here.
- Physical storage/power loss, host-crash behavior, target cache modes,
  arm64, independent host/custody and backup freshness.
- #456 remains a hard authority gate; no cutover, dispatch, production
  default or authority change is authorized.

## Linux arm64 guest-reset CI profile, 2026-12-18 (checked in; hosted pending)

**Scope:** branch `delivery/456-arm64-guest-eio` on base
`80f7fb0533fa0181f5de45c89130617d3863f333`. This slice extends the existing
QEMU abrupt-reset harness to the arm64 Linux target and adds a bounded
GitHub-hosted arm64 CI job. It changes no production ledger behavior,
default, schema, roadmap gate or Cloudflare surface; #456 remains a hard
authority gate and the current store remains authoritative. The arm64 job
has **not** run on GitHub-hosted CI yet, and this macOS host cannot execute
arm64 QEMU; no arm64 guest-reset proof is claimed here.

### Feasibility findings

- GitHub-hosted arm64 runners are available for this public repository:
  `chester-hill-solutions/cf-opencode` is public and the GitHub-hosted
  runner reference lists `ubuntu-24.04-arm` (Ubuntu 24.04 arm64). Bun
  1.4.5 publishes a `bun-linux-aarch64.zip` release asset, so the pinned
  Bun version used by `guest-reset` is available for the runner.
- Ubuntu 24.04 arm64 provides the bounded host packages: `qemu-system-arm`
  contains `/usr/bin/qemu-system-aarch64`, `busybox-static` contains
  `/usr/bin/busybox`, `cpio` contains `/usr/bin/cpio`, and `e2fsprogs`
  provides `/usr/sbin/mkfs.ext4` plus `/etc/mke2fs.conf`.
- Pinned Debian 13 arm64 packages were fetched from `deb.debian.org` and
  SHA-256 verified for `stage-ubuntu.sh`:
  - `linux-image-6.12.117+deb13-cloud-arm64_6.12.117-1_arm64.deb`
    (`linux-signed-arm64`): `cc33e288505c3271539beab498aeb4f25e27b8f7c0c49ddb6c506b6d3c50c22f`.
  - `dmsetup_1.02.205-2_arm64.deb`: `f802c1ec2d6f45a6544f09c5da72f9688e06208d12bb76ac9b25f2cfa8033306`.
  - `libdevmapper1.02.1_1.02.205-2_arm64.deb`:
    `4d783b235eb9857ec96fabd0f161a84426706d079ec82ef5a91cbbf9dd644904`.
- The pinned arm64 kernel package contains `boot/vmlinuz-6.12.117+deb13-cloud-arm64`
  (ARM64 boot Image with EFI signature and `ARMd` magic at offset 0x38;
  QEMU 8.2 direct arm64 boot reads this format), `virtio_blk.ko.xz`,
  `dm-mod.ko.xz` and `dm-flakey.ko.xz` at the same module paths as amd64.
  Module metadata matches x86_64: `virtio_blk` and `dm_mod` have no
  dependencies; `dm_flakey` depends on `dm-mod`. Its config has
  `CONFIG_VIRTIO=y`, `CONFIG_VIRTIO_PCI=y`, `CONFIG_VIRTIO_BLK=m`,
  `CONFIG_BLK_DEV_DM=m`, `CONFIG_DM_FLAKEY=m`, `CONFIG_EXT4_FS=y`,
  `CONFIG_DEVTMPFS=y` and `CONFIG_SERIAL_AMBA_PL011_CONSOLE=y`.
- On arm64 `virt`, QEMU's `if=virtio` shorthand selects `virtio-mmio`
  (`CONFIG_VIRTIO_MMIO=m`, not staged), not PCI. The arm64 boot path
  therefore attaches the disk explicitly as
  `-drive if=none,id=port456disk,... -device virtio-blk-pci,drive=port456disk`,
  using the kernel's built-in `virtio_pci` transport with the loaded
  `virtio_blk` module. It uses `-machine virt`, `console=ttyAMA0` and the
  same QEMU TCG (`-accel tcg,thread=multi -cpu max`) without KVM.
- The arm64 `dmsetup` binary requires glibc 2.38 and its ldd closure needs
  `libselinux` and `libudev`; Ubuntu 24.04 supplies glibc 2.39 and both
  host libraries. `pack.sh` still fails fast on any unresolved `ldd` entry,
  selects the host multiarch library directory (`x86_64-linux-gnu` or
  `aarch64-linux-gnu`), and refuses a staged kernel that does not match the
  host architecture.

### What was added

- [`vm/stage-ubuntu.sh`](../../bench/hybrid/standalone/pglite/vm/stage-ubuntu.sh)
  now selects the pinned Debian package set from the host architecture
  instead of hard-coding amd64, with the arm64 kernel, `dmsetup` and
  `libdevmapper` URLs and SHA-256 digests above. The x86_64 package URLs and
  hashes are unchanged. It checks the staged modules and helpers for the
  selected multiarch path.
- [`vm/pack.sh`](../../bench/hybrid/standalone/pglite/vm/pack.sh) derives the
  multiarch library directory and kernel architecture from the host, copies
  the matching Bun runtime libraries, stages the `libdevmapper` path under
  that multiarch directory, and checks that the staged kernel matches the
  host before building the initramfs.
- [`vm/boot.py`](../../bench/hybrid/standalone/pglite/vm/boot.py) adds
  `guest_arch()` and an arm64 QEMU invocation (`qemu-system-aarch64`,
  `-machine virt`, `console=ttyAMA0`, explicit `virtio-blk-pci` disk) while
  preserving the existing x86_64 `pc`/SeaBIOS/`ttyS0` invocation. The same
  `ledger-barrier`, `ledger-faults`, `ledger-eio` and `sqlite-full`
  profiles and strict Python observers are reused without a second harness.
- [`vm/test_boot.py`](../../bench/hybrid/standalone/pglite/vm/test_boot.py)
  adds host observer tests for arm64 and x86_64 boot arguments and
  architecture-specific library paths.
- [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) adds job
  `guest-reset-arm64` on `ubuntu-24.04-arm` (job timeout 30 minutes, step
  timeout 25 minutes). It installs `qemu-system-arm`, `busybox-static`,
  `cpio`, `e2fsprogs`, `xz-utils`, `ca-certificates` and `curl`, runs
  `stage-ubuntu.sh`, then requires three `ledger-barrier` resets,
  `ledger-faults` with all seven checks, `ledger-eio` with all five
  phases/checks and the `sqlite-full` negative control to fail with loss.
  It preserves `guest-reset-arm64-evidence` as a JSONL artifact. The
  existing `guest-reset` job/artifact and its timeouts are unchanged.
- [`vm/README.md`](../../bench/hybrid/standalone/pglite/vm/README.md)
  documents the arm64 profile, pins, direct-boot/virtio details and limits.

### Local checks on Darwin (not Linux/QEMU or arm64 proof)

Environment: macOS arm64, Bun 1.4.4, Python 3.15.2. No QEMU or Linux guest
is available on this host, so the arm64 job and all QEMU profiles were
**not** executed here.

| Check | Result |
| --- | --- |
| `cd bench/hybrid/standalone/pglite/vm && python3 -B -m unittest discover` | 38 tests OK (3 new architecture/boot tests) |
| `bash -n stage-ubuntu.sh pack.sh` and `sh -n init` | pass |
| Python AST parse of `boot.py` and `test_boot.py` | pass |
| Ruby YAML parse of `.github/workflows/ci.yml` | pass; jobs `check`, `guest-reset`, `guest-reset-arm64`, `container-smoke`, `container-handoff` |
| `bun --no-env-file --no-install test tests/work-register.test.ts` | 5 pass, 0 fail (2013 assertions) |
| `bun --no-env-file --no-install test tests/standalone-workspace-ledger.test.ts tests/standalone-workspace-ledger-barrier.test.ts` | 36 pass, 0 fail (373 assertions) |
| `bun install --frozen-lockfile --offline` | 629 packages from cache |
| `bun run check:dry` | pass (51/30 clones, 433/270 duplicated lines) |
| `bun run check:config` | pass |
| `node scripts/check-lint-ratchet.mjs` | pass: 1666 files, 868 existing identities, no new debt |
| `bun run check:file-size` | pass (4 existing files over 800 lines, no growth) |
| `bun run check:telemetry` | pass |
| `git diff --check` | pass |
| Debian arm64 package fetch and SHA-256 check | kernel, `dmsetup` and `libdevmapper` match the three pinned digests |

### Still pending before any authority transfer

- Hosted `guest-reset-arm64` execution and `guest-reset-arm64-evidence`
  artifact inspection on the exact PR head; arm64 guest-reset, ext4
  ENOSPC/EIO, dm-flakey barrier and `sqlite-full` control remain unproven
  until then.
- Physical storage/power loss, host-crash behavior, target cache modes
  other than `cache=writeback`, filesystems other than ext4, independent
  host/custody and backup freshness.
- The x86_64 `guest-reset` hosted evidence for `ledger-eio` remains a
  separate pending check on its branch/PR; this slice changed no x86_64
  pins or profiles. #456 remains a hard authority gate; no cutover,
  dispatch, production default or authority change is authorized.
