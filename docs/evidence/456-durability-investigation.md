# #456 · Durability boundary investigation, 2026-12-17

**Blocked for authority · investigation only.** Base `044e538` on branch
`investigation/456-durability`. No storage authority, runtime behavior,
defaults, schema or production data were changed. Current spending, approvals
and durable jobs remain on the existing store. #457 stays gated.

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
