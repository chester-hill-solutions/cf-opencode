# Can the standalone controller acknowledge a PGlite commit?

**Durability unproven. Keep budgets and approvals on the current store.**
Keep jobs and settlement there too. Inspect the original request before retrying
an uncertain action. A rebuildable search index can be evaluated independently.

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

## Local result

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
  of the database. Kill the child before commit, after acknowledgement or
  during a second uncommitted transaction. On fresh reopen require the exact
  acknowledged receipt and wake pairs, including an empty set before commit.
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
  This synthetic fault leaves actual storage exhaustion untested.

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

## What remains blocked

1. **Disk full.** Use a dedicated, disposable quota-limited volume. Exercise
   ENOSPC during commit and checkpoint. Reopen after freeing capacity and
   check that failures were surfaced and all acknowledged pairs remain.
   Never exhaust a shared host disk.
2. **Machine loss.** Use an isolated VM with a documented storage cache model
   and an independent, durable receipt recorder outside the VM. Interrupt it
   abruptly at the same transaction boundaries, then compare recovered IDs
   against that recorder. Reconcile any ambiguous commit before replay.
   A process kill cannot establish this property.
3. **Restore.** Rehearse restoring the database and workspace together on an
   independent host. Verify key access, generations, holds and outstanding
   jobs before enabling the sole writer. Record actual loss and recovery time.

## PORT-0 decision for the standalone host

This [#456 investigation](https://github.com/chester-hill-solutions/cf-opencode/issues/456)
proposes PGlite behind the [standalone transaction boundary](../../../../docs/roadmap.md#standalone-host-and-cutover-retained-port-scope).
The [SQLite FULL implementation](../../../../scripts/standalone-workspace-ledger.ts)
remains the behavioral reference. Leave the existing Cloudflare deployment
and standalone paths unchanged. Linux x64 is the tested host. The probe
records the CPU without enforcing an architecture restriction.
Qualify arm64 separately before claiming support. No CPU is cleared for
PGlite authority by this probe.

One trusted controller would hold an OS-enforced exclusive lock and serialize
one connection on private local storage. Fence stale owners by generation.
Keep files, backups and credentials outside agent sandboxes. No shared
filesystem failover, second ledger or automatic takeover.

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

If the VFS gap persists, prefer supported PostgreSQL behind the same port
when operating a service is acceptable. Qualify its WAL flush, storage and
restore path with the same fault matrix. A verified durable journal would
preserve an embedded install but must itself be the sole authority, persist
ordered complete transactions before acknowledgement, recover torn tails
and rebuild the PGlite projection. That adds replay and compaction risk.
Until one option is proven, refuse authority migration and any fallback to
volatile storage.
