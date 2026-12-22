# Can the standalone controller acknowledge a PGlite commit?

**Keep budgets, approvals, jobs and settlement on the current store.**
In [abrupt guest resets](vm/README.md), PGlite NodeFS lost an acknowledged
receipt and wake even with PostgreSQL fsync enabled. SQLite DELETE/FULL
alone also lost an acknowledged pair. Inspect the original request before
retrying an uncertain action. Use PGlite only for rebuildable derived data
in these experiments.

## Run the disposable diagnostic

From the repository root on Linux x64, use Bun 1.4.5 and allow `strace` to
observe its own children. This package has its own lockfile. Each case uses
a private disposable directory under `/tmp`. Leave room for a fresh cluster.

```sh
cd bench/hybrid/standalone/pglite
bun install --frozen-lockfile --ignore-scripts && bun run probe
```

The verdict goes to stderr. Stdout contains JSON with the host, synthetic IDs,
aggregate counts and next action for each case. A **PASS** covers only the
named observation. Specifically, a **PASS** on either `/sync` case means
the trace captured database opens and the separate control-file fsync. Read
`persistence` for the durability decision. **FAIL** means an assertion failed
or a required fixture failed to run. **BLOCKED** identifies missing evidence.
Exit zero means the diagnostic succeeded. Run
`bun test ./probe.test.ts` for the regressions. **`bun run qualify` must exit
nonzero** while the authority decision is blocked, even on a clean diagnostic.

## Original process-only diagnostic

The [local report](evidence.json) captured 10 passes and 4 blocked cases.
All six process restarts recovered exactly the acknowledged pairs. Both
traces saw one control fsync. Neither saw a database sync, even after
enabling PostgreSQL fsync. The relation write fault caused a rejection.
The WAL fault produced no answer in five seconds. Only the first pair
survived the subsequent forced stop. This leaves ordered persistence and
WAL error handling unproven.

The report is stdout from `bun run probe` with strace 6.13 on the #456
working tree based on `e3d3cf1810419fb78ff42e15c0be702363f6cd5f`.
`cat package.json bun.lock probe.ts child.ts checks.ts | sha256sum` gave
`ecae7323532c4c7183d71d8150d04cbb3f74a7adc64bfc2d97a79f3409574893`.
Keep raw traces, private paths, credentials and real workloads out of reports.

## What this tests

- **Process loss.** A parent observes a child's acknowledgement independently
  of the database. Kill the child before commit (nothing survives), between
  COMMIT and acknowledgement (the receipt and wake must survive together,
  but the caller knows neither succeeded), after acknowledgement, or during
  a second uncommitted transaction (exactly the first pair survives).
  An empty acknowledgement ledger alone cannot authorize a retry.
  This checks recovery with the host kernel and page cache still alive.
- **Persistence boundary.** Use a fresh [NodeFS](https://pglite.dev/docs/filesystems)
  directory with `relaxedDurability: false`, once with defaults and once with
  `-F` removed as a diagnostic. The sync case is a minimal reproducer for
  [electric-sql/pglite#1107](https://github.com/electric-sql/pglite/issues/1107)
  (open at pickup, originally reported against 0.5.8). Check SQL settings,
  commit, checkpoint and close under tracing. A separate explicit control-file
  fsync and database opens must be visible for a useful trace.
- **Corrupt directory.** Damage the control file of a disposable closed
  cluster. Require reopening to fail. Unexpected reinitialization or acceptance
  would put previously acknowledged actions at risk.
- **Simulated ENOSPC.** After an acknowledged pair, intercept one database
  write through the NODEFS error mapper, separately for relation data and the
  write-ahead log (WAL). Require rejection, no second acknowledgement and
  only the first pair after reopen. A stalled WAL write followed by a forced
  stop leaves the outcome unresolved even if the first pair survives.
  The original diagnostic uses synthetic faults. The separate volume
  experiment below exercises a real capacity limit.

### Minimal upstream reproducer

After the frozen install, run this from the same directory. Keep the trace
private, compare the control and database paths locally, then delete the trace.

```sh
trace=$(mktemp) &&
strace -f -y -e trace=fsync,fdatasync,syncfs,sync,msync,openat,open -o "$trace" bun -e '
  import { PGlite } from "@electric-sql/pglite"
  import { mkdtempSync, rmSync, openSync, writeSync, fsyncSync, closeSync } from "node:fs"
  for (const experiment of [false, true]) {
    const dir = mkdtempSync("/tmp/pglite-sync-")
    try {
      const db = await PGlite.create(dir + "/db", {
        relaxedDurability: false,
        ...(experiment ? { startParams: PGlite.defaultStartParams.filter(p => p !== "-F") } : {})
      })
      console.log((await db.query("SHOW fsync")).rows)
      await db.exec("CREATE TABLE tx(id int); INSERT INTO tx VALUES (1); CHECKPOINT")
      await db.close()
      const fd = openSync(dir + "/control", "wx")
      writeSync(fd, "ok")
      fsyncSync(fd)
      closeSync(fd)
    } finally {
      rmSync(dir, { recursive: true })
    }
  }'
grep -E 'fsync\(|fdatasync\(|syncfs\(|msync\(|O_D?SYNC' "$trace"
unlink "$trace"
```

### Inspect the shipped VFS

In `node_modules/@electric-sql/pglite/dist` from the locked 0.6.3 release,
inspect the following `sourcesContent` entries and generated JavaScript.

| Source | Persistence behavior |
| --- | --- |
| `chunk-PURHYGXJ.js.map`, `src/pglite.ts` | `defaultStartParams` contains `-F`. With relaxed durability off the wrapper waits for `fs.syncToFs`. |
| `fs/nodefs.js.map` and `chunk-TJQEADO5.js.map`, `src/fs/base.ts` | NodeFS mounts Emscripten NODEFS, inherits the empty `EmscriptenBuiltinFilesystem.syncToFs` and calls `FS.quit()` on close. |
| `pglite.js` | `___syscall_fdatasync` validates the descriptor then returns success. `_fd_sync` calls an optional stream hook. NODEFS lacks that hook and its `msync` calls the write path. File creates, renames, writes and closes call synchronous JS APIs without a demonstrated ordered host flush. |

Verify a future fix against the installed package. Require successful file and
parent-directory persistence in the right order through commit, rename,
checkpoint and shutdown. Inject write and flush errors and verify their
propagation to the caller before any acknowledgement.

## Which source should the standalone controller qualify next?

**Keep the current store running.** For a single-host, embedded deployment,
qualify the SQLite journal **with a directory sync before acknowledgement**
next. Keep the plain FULL configuration as a failure control. In this
experiment a committed hold remains available while PGlite is offline
or rebuilding. A full PGlite snapshot after
every hold also preserves one authority, but each acknowledgement waits for
a complete export, verification and publication. Reserve snapshots for
periodic backup research. Neither candidate has earned authority over live work.

### What the operator can trust

| Observation | Safe response |
| --- | --- |
| Another controller owns the journal | Leave the owner and its files alone. Check the original request with that owner. After a confirmed exit, reopen the original directory explicitly. |
| A delayed command has a stale generation | Discard it. Look up the original key with the current owner before deciding what to do next. |
| A reply went missing | Look up the original operation key in the authoritative source. A matching held receipt and wake record one reservation. They do not prove that an external action completed or settled. Keep unknown costs on hold and reconcile separately. |
| The same key has a different intent | Reject it. Inspect the original request before considering new work. |
| A write or directory sync fails | Keep the original error and treat the commit as uncertain. Stop dispatch, correct the storage problem and close the failed handle. Reopen the original journal and reconcile the same key before any retry. |
| The projection is stale or offline | Use the original journal for the hold. Rebuild PGlite from committed entries and verify every row before serving derived reads. |
| The authority is missing, damaged or publication is ambiguous | Stop dispatch. Restore and reconcile against independent evidence. Never authorize from the projection or silently select an older snapshot. |

### Check who can write

From this directory after the frozen install, use Linux with
`/usr/bin/flock` and run `bun test ./journal/controller.test.ts`.
The [controller](journal/controller.ts) takes a nonblocking exclusive lock
on the private journal directory before provisioning or opening SQLite.
It keeps that descriptor through commit, directory sync and ledger close.
A paused process still owns the lock. The kernel releases it on process
exit. No owner file needs deletion.

Each open creates a fresh generation. Reads and reservations must supply
that generation. An old request cannot create a new hold through a later
owner. The [tests](journal/controller.test.ts) race separate processes,
attempt a competing open and provisioning at interruption points, then
kill the owner and check the original receipt and wake before retrying.
They also check that a late close cannot release the new owner's lock.

This advisory lock covers cooperating controllers on the same local
directory. The earlier direct ledger experiments bypass it. Generation
checks do not coordinate different machines, prevent replacement of the
entire storage volume or provide authorization to external services.

### Repeat the comparison

Run these earlier storage measurements separately. The journal timings
exclude controller locking and generation checks. The snapshot fixture needs
Linux `/usr/bin/flock` and temporary storage for every retained generation.
Leave at least 1 GiB free on `/tmp`.

```sh
bun test ./journal/journal.test.ts
bun test ./snapshot/snapshot.test.ts
bun ./journal/measure.ts
bun ./journal/measure.ts --directory-sync
bun ./snapshot/measure.ts
```

One local run on Linux x64 with Bun 1.4.5 and PGlite 0.6.3, based on
`eb7c34bc12a4857a5ae779d1b1e7691f6cd29a62`. Each writer submitted ten
synthetic holds in order. Acknowledgement timings exclude Bun startup,
initial provisioning and projection work. The journal took 19.144 ms to
provision and open in the baseline and 18.057 ms with directory sync.
Snapshot timings include publishing and verifying the entire database.
The runs used a shared host at different times. With ten operations per
trial these measurements cannot isolate the cost of one sync or predict
production latency.

| Candidate | Median / total to acknowledge | Logical bytes retained | Time to recover |
| --- | --- | --- | --- |
| [SQLite FULL plus directory sync](journal/directory-sync.json) | 2.557 / 28.637 ms | 12,288 source + 40,090,476 projection | 1.553 ms through original lookup, 1.855 ms through validating ten pairs |
| [SQLite FULL baseline](journal/evidence.json) | 2.204 / 24.023 ms | 12,288 source + 40,090,476 projection | 1.391 ms through original lookup, 1.514 ms through validating ten pairs |
| [PGlite snapshots](snapshot/README.md) | 686.30 / 7,933.47 ms | 447,996,509 | 819.75 ms through validating ten pairs |
| Snapshots with 4 MiB of extra text | 1,017.63 / 11,021.00 ms | 731,325,533 | 1,068.22 ms through validating ten pairs |

The [journal test](journal/journal.test.ts) kills the writer before commit,
between commit and reply, and between reply and projection. It checks exact
held IDs after reopening, rejects changed intent and returns one receipt on
identical retry. It also removes a wake index entry while the projection is
healthy, blocks projection startup after a successful commit, kills two
consecutive rebuilds and verifies convergence on two more replays. The
diagnostic accepts only `op-1` through `op-10`, scans the complete journal
and assumes a single writer. The test leaves production scheduling,
revocation, deletion, compaction and external settlement unverified.

The [journal prototype](journal/authority.ts) uses the existing SQLite
`DELETE` and `synchronous=FULL` path. Set `{ directorySync: true }` on
both `provision` and `openAuthority` for the experimental controller. It
checks the original private directory identity through a no-follow handle
and calls `fsync` after commit, before returning a result. This also covers
matching retries, held lookups and event reads. A directory failure leaves
the handle unusable even if the error was transient. The test injects an
error before the sync on the first reservation and again on a fresh retry.
It verifies that the damaged handles refuse new reservations and reads,
then recovers one original held pair. A separate kill interrupts the gap
between commit and directory sync.

Two separate syscall traces, each starting with an already provisioned
fixture, observed rollback journal sync, directory sync, journal sync,
database sync and journal unlink in that order. Only the experimental
controller then synced the directory again. This extra application step
is distinct from selecting [SQLite EXTRA](https://www.sqlite.org/pragma.html#pragma_synchronous),
which syncs the directory after unlink within DELETE mode. Neither process
kills nor syscall sequences prove persistence across machine loss.

The [snapshot test](snapshot/snapshot.test.ts) exercises a locked writer.
Each commit publishes a verified full database generation and atomically
replaces a pointer containing its checksum. A crash between publishing the
archive and replacing the pointer leaves an orphan generation and blocks
recovery. The fixture retains generation zero and all ten subsequent archives.
File sizes exclude transient writes, allocation overhead and backups.

Snapshot restart loads the current generation in a new process after lock
acquisition. Journal restart opens a fresh source handle in the same process.
A separate fresh PGlite projection took 4,117.844 ms to open and 13.340 ms
to replay and verify ten validated baseline journal entries. The directory
sync trial observed 4,868.866 ms to open and 13.631 ms to replay and verify.
The journal can answer an original-request lookup before projection startup.

### Additional fault tests

The [full-volume probe](volume/README.md) exhausted a private 128 MiB
Linux tmpfs inside a disposable container. Plain PGlite acknowledged the
first pair, then rejected the second transaction with PostgreSQL error
`53100`. A new reader found only the first pair after capacity was freed.
This covers a real capacity error in that relation write. It leaves the
stalled WAL fault, physical disk behavior and journal durability unresolved.

The [controller capacity test](volume/README.md#sqlite-controller-at-capacity)
used a separate 112 MiB tmpfs. On `a7180a8` an automatic SQLite rollback
led the ledger to attempt another rollback, masking the original error.
The [regression](../../../../tests/standalone-workspace-ledger.test.ts)
reproduced that failure. The ledger now rolls back only an active transaction.
All nine ledger tests passed after the fix. In the container the second
reservation returned `SQLITE_FULL`. Even after capacity was freed, the
controller refused reads and writes and kept the lock until close. A fresh
process verified only the first pair before a matching retry.

### What changed after an abrupt guest reset?

The [default VM profiles](vm/README.md) test storage engines separately
from the controller. An observer outside QEMU records the expected receipt ID
and waits for each guest's own serial acknowledgement. It then kills the
guest without a clean shutdown, boots a reader on the same ext4 virtual
disk and checks for exactly one matching receipt and wake. The virtio drive
uses `cache=writeback`.

The five-profile rerun reproduced the matched immediate-reset results.
PGlite NodeFS lost **both** rows with default settings and with PostgreSQL
fsync enabled. SQLite DELETE/FULL alone also lost both. SQLite DELETE/EXTRA
and DELETE/FULL with an explicit directory sync before acknowledgement
each recovered the pair. The combined command exited 1 because three
profiles lost data. Timing can affect outcomes. One lost acknowledged pair
is sufficient to reject a profile even if another run recovers the data.
A successful engine trial does not qualify the controller or a physical device.

The separate [opt-in journal drill](vm/README.md#opt-in-journal-drill)
ran the journal prototype with `--engine journal-dir` and directory sync
enabled. After the reset, lookup and the event log matched the external
acknowledgement before any retry. Repeating the original request returned
the same hold and left exactly one receipt and wake. A changed intent was
rejected. This earlier drill exercised the journal without controller fencing.

The [controller recovery drill](vm/README.md#opt-in-controller-recovery)
used `--engine journal-owner`. After the outside observer saw the
acknowledgement and killed QEMU, the controller reopened under a fresh
generation and recovered the exact pair before replay. The matching retry
returned the original hold without duplicating it. The owner
rejected a changed intent and a valid second reservation carrying the old
generation. This exercises the prototype on one disk. Production dispatch,
external settlement and host power loss remain unverified.

### What can a backup recover?

The [offline restore rehearsal](restore/README.md) compared a closed
journal image with independently recorded acknowledgements. It recovered
two of three pairs. The first hold was unresolved. A separate synthetic
record showed the second had been resolved. The third was acknowledged
after the backup and was missing from the image.
The restored controller rejected a stale read. Dispatch stayed disabled.
These same-host checks establish no recovery point or recovery time guarantee.

## What remains blocked

1. **Physical storage.** Use a dedicated, disposable quota-limited volume. Exercise
   ENOSPC during commit and checkpoint. Reopen after freeing capacity and
   check that failures were surfaced and all acknowledged pairs remain.
   Never exhaust a shared host disk.
2. **Controller and host loss.** Repeat the interruption matrix on the
   actual controller with an independent durable receipt recorder. The VM
   test loses the guest kernel and page cache while the host remains up.
   Verify the target storage cache and power-loss behavior separately.
   Reconcile any ambiguous commit before replay.
3. **Restore.** Rehearse restoring the database and workspace together on an
   independent host. Verify key access, generations, holds and outstanding
   jobs before enabling the sole writer. Record actual loss and recovery time.

## PORT-0 decision for the standalone host

This [#456 investigation](https://github.com/chester-hill-solutions/cf-opencode/issues/456)
recommends further qualification of a journal with the explicit directory
sync added around the [existing SQLite ledger](../../../../scripts/standalone-workspace-ledger.ts)
for the [standalone host](../../../../docs/roadmap.md#standalone-host-and-cutover-retained-port-scope).
PGlite can serve as a rebuildable projection. It cannot authorize spending,
approvals or retries. Leave the existing Cloudflare deployment and standalone
paths unchanged. Linux x64 is the tested host. The probe
records the CPU without enforcing an architecture restriction.
Qualify arm64 separately before claiming support. No CPU is cleared for
PGlite authority by this probe.

The prototype exercises one trusted controller with a local advisory lock
and one serialized connection. Keep files, backups and credentials outside
agent sandboxes. No shared filesystem failover, second ledger or automatic
takeover.

On restart with retained storage, every acknowledged pair must survive.
After disk loss, the following **proposed rehearsal targets** require operator
agreement and measurement.

| Source | Recovery point (RPO) | Restore time (RTO) |
| --- | --- | --- |
| Independent database backup | At most 15 minutes old | One hour |
| Workspace | Last verified consistent checkpoint | Four hours |

An older backup can omit already charged actions. Block dispatch after
rollback until restored requests and holds have been reconciled with
independent provider receipts and approval records. Keep uncertain actions
on hold. These targets give no guarantee of zero loss after disk failure.

Before an embedded journal can become authoritative, verify that complete
transactions persist in order before acknowledgement. Test interrupted
writes, log compaction and rebuilding the projection. If running a service
is acceptable, evaluate supported PostgreSQL behind the same transaction
boundary. Qualify its WAL flush, storage and restore path with the same
fault matrix. Until one option is proven, refuse authority migration and
any fallback to volatile storage.

## Scoped state and wake at COMMIT (#457)

[Independent fixture](commit-pair.test.ts) only. **#456 remains negative: both
PGlite NodeFS modes lost acknowledged pairs on guest reset.** The existing
store retains spending, approvals and durable jobs. A clean close and reopen
tests transaction visibility, not machine-loss durability.

Linux CI runs this fixture in the controller ownership and restore step after
the portability check installs and verifies the frozen PGlite graph. The step
prints `bun --version` and runs the pair test in a separate Bun process with
automatic installation disabled. Use the version in that run's log; the job
tracks `latest` rather than pinning the package's target.

From the repository root on a trusted host with both locked package caches:

```sh
bun install --offline --frozen-lockfile --ignore-scripts
(cd bench/hybrid/standalone/pglite && bun install --offline --frozen-lockfile --ignore-scripts)
bun --no-env-file --no-install test bench/hybrid/standalone/pglite/commit-pair.test.ts tests/standalone-conversation-storage.test.ts tests/standalone-workspace-ledger.test.ts tests/work-register.test.ts bench/hybrid/standalone/pglite/probe.test.ts
```

The same observer runs against the existing scoped SQLite ledger through
`mutateConversation` and fixed SQL in a private disposable PGlite directory
(`relaxedDurability: false`). Both read generation and stage state and wake
in one transaction. The callback pauses after reading both writes back.
Receipt and dispatch **spies** consume only the resolved transaction result.
They must be silent while held and after rejection. No dispatcher runs.

| Case | Required observation |
| --- | --- |
| SQLite commit rejection | A second connection holds a shared read lock through the ledger's 10 s busy timeout. COMMIT fails with `SQLITE_BUSY`. |
| PGlite commit rejection | An extra fixture row violates an initially deferred foreign key. COMMIT fails with SQLSTATE `23503`. |
| Reopen after either rejection | Generation 1, neither state nor wake. |
| Successful repeat | Exact pair returned once and present together on reopen. |
| Delayed generation 1 request after rotation to 2 | Same current handle rejects the replacement before staging; original pair and generation 2 survive reopen. |

The second scope must remain empty at generation 9 throughout. Generation
checks are fixture assertions inside the respective transaction callbacks,
not a product ownership mechanism. This does not exercise competing host
processes, nested transactions, migrations, crash recovery or real dispatch.

Local run, 2026-12-16: macOS 27.2.1 arm64, Bun 1.4.4 (not the package's
1.4.5 target), SQLite 3.54.0, locked PGlite 0.6.3. Both comparison arms
passed; combined command 23 passed, 0 failed, 2 skipped (Linux-only NodeFS
restart and missing-strace qualification tests).

## Scoped KV parity (#457)

The [same assertions](scoped-kv.ts) run on the existing SQLite conversation
adapter and on PGlite 0.6.3 in the [commit-pair test](commit-pair.test.ts).
The existing Linux controller step selects this file. With the frozen root
and PGlite graphs installed, run from the repository root:

```sh
bun --no-env-file --no-install test bench/hybrid/standalone/pglite/commit-pair.test.ts
bun --no-env-file --no-install test tests/standalone-conversation-storage.test.ts tests/standalone-workspace-ledger.test.ts tests/work-register.test.ts
```

The PGlite test binds four operations to the transaction it receives. A
composite scope/key identifies one JSONB value; `starts_with` and C ordering
match the reference's literal substring and binary key order for the tested
keys. Each run uses a private disposable directory and two synthetic scopes.

- Check absent versus JSON null, overwrite, read-your-writes, delete twice,
  same-key isolation, concurrent increments and expired handles after commit
  and rollback. Reopen after aborting a delete, overwrite and insert.
- Match a supplementary Unicode character plus literal `%_` against decoys.
  Require ordered results at the exact cap, reject overflow at explicit 1
  and default 256, admit limit 1000 and reject 0, fractional and 1001.
  Overflow must undo the writes, not return a truncated list.
- Compare epoch milliseconds, ISO text, nested null and all 256 byte values
  after canonical base64 decoding. Also save and read the repository's
  [versioned proof chunks](../../../../src/conversation/native-writer-proof-store.ts).
  Replacing the reference version with `2` or `"1"` must abort the transaction;
  the original v1 reference must still verify on reopen. These are JSON
  value and consumer-version checks, not raw typed-array or schema migration tests.

Local macOS arm64, Bun 1.4.4: 4 passed (two parity and two commit-pair),
19 reference/register tests passed. This covers one process and clean reopen.
Nested misuse, cross-process ownership, migration and crash durability remain
separate. **#456 reset losses still block authority transfer.**

## Offline owner race (#457)

On Linux with `/usr/bin/flock`, the commit-pair command above also runs
[the owner test](owner.test.ts). The parent creates a private temporary
directory. Two Bun children signal readiness before the same start barrier.
Each must take the [journal directory lock](journal/controller.ts) before
opening NodeFS. Require a specific busy refusal and exit from one child,
a committed PID-tagged pair from the other, and another busy refusal while
the winner holds the directory. Kill the winner with `SIGKILL`.

A fresh process stages v2 DDL, a two-scope backfill and its revision in
one transaction. Kill it before commit. Reopen under lock: require the
winner's pair, only revision 1 and no new table. Apply v2, advance the
conversation generation, and submit the winner's old token through the
current handle. The [same transaction as the commit test](pair-store.ts)
locks and checks the scope row before either write. Verify both records
are unchanged. Hold a current write and require nested and concurrent
calls to reject within one second (one active, zero waiting). Reopen to
check the new pair, sibling isolation, both backfilled rows and no-op
replay. Also reject a symlink at the database path and an unknown revision.

### Committed migration interruption (#457)

The same Linux-only owner test adds a child stage that initializes both
scopes and revision 1, commits the v2 DDL, two-scope backfill and revision 2,
then pauses before acknowledging the upgrade. The parent kills it with
`SIGKILL`. A successor reopens under the directory lock and requires
revision 1 and 2 exactly once, both migrated rows, `migrate(db)` returning
`false`, and the same result on a second reopen. Local macOS runs skip this
case; Linux CI must report it passed alongside the existing owner cases.

### Misplaced cluster regression (#457)

On 4d7a55d, moving a closed, valid `db` under a second private root with
its own matching parent marker admitted the callback: `PG_VERSION` alone
did not identify the database. The fixture now stores its marker inside
Postgres at bootstrap. Reopen checks that marker and the supported revision
sequence before calling the owner. The test moves the cluster back, checks
the generation-2 pair, then adds revision 3 and requires refusal on reopen
as well as during migration. This guards callback admission, not engine
startup: PGlite opens the directory before the SQL checks.

Replay on Linux with the pinned dependencies:

```sh
bun --no-env-file --no-install test bench/hybrid/standalone/pglite/commit-pair.test.ts
```

2026-12-17, macOS arm64, Bun 1.4.4, PGlite 0.6.3: four comparison cases
passed; Linux race skipped. In temporary copies with Darwin's `/private/tmp`
normalized and Perl `flock(STDIN,6)` in place of util-linux, the misplaced
cluster reached the callback before the fix; the revised race passed 29
assertions including two actual SIGKILLs. The journal suite initially had
eight child exits before the kill barrier (Darwin path guard); normalizing
the child path gave 12/12 passes. These are local smoke results only.

Calling only the existing `processLoss` loop with the same temporary child
path normalization matched the parent oracle in all six cases: no pair
before commit, exactly pair 1 after acknowledgement and during the next
transaction, in both startup modes. A later combined comparison, ledger,
conversation and register run had 22 passes, one Linux skip and a PGlite
KV failure (errno 51, ENOSPC; 169 MiB free after cleanup). Stopped there.
This incidental error is not a controlled capacity experiment. After restoring disk headroom the storage owner reran the combined checks:
23 passed, Linux race skipped. The unmodified owner race still needs Linux CI.

These are fixed synthetic transitions under a cooperative process lock.
They do not qualify arbitrary path replacement, agent isolation, legacy
SQLite import, a production admission queue or durability across machine
reset. **#456 remains negative. The existing store retains authority.**
