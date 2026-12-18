# #457 / #458 production ledger owner seam and wake fault slice

Date: 2026-12-18. Base: `80f7fb0533fa0181f5de45c89130617d3863f333`, rebased onto `c7e6dc421194294966d9cc5816f0ce0e6c870300`.
Branch: `delivery/457-458-durable-p0`. Parent owns PR creation and review.

This is a bounded local/portable slice only. **#456 remains a hard authority hold**
and the current store remains authoritative. No Cloudflare surface, deployment,
credential, spending, roadmap gate or production authority changed. No hosted CI
ran for this revision.

## What changed

### Production checked ledger and owner seam (#457)

- `scripts/standalone-workspace-ledger.ts` now gives an exclusive owner lease to
  one process per database directory. Handles in the same process share that
  lease and fence; closing the last handle releases ownership. On Linux with
  `/usr/bin/flock` it takes a non-blocking `flock(2)` on the verified SQLite
  database descriptor; provisioning creates the private database file with
  `O_CREAT|O_EXCL` and locks that same descriptor before initializing it.
  Otherwise it falls back to the existing PID-token lock protocol (now shared
  with the packaged host lock), with in-process live tokens refused rather
  than reclaimed. Refusal happens before SQLite opens an existing database.
- Persistent owner metadata is stored in the owned schema version 1 record
  (`\u0001standalone-ledger:owner`) inside the existing `kv` table, hidden
  from transaction `get/list`, rejected as a user key and validated on open.
  Unknown/future schema versions, malformed owner records, foreign schema
  objects, aliases and symlinks refuse before any write. Read-only opens do not
  mutate database bytes.
- The owner generation advances when a lease opens after a persisted write;
  the new generation is persisted in the same checked transaction as the first
  protected mutation (with the existing directory barrier after commit).
  Transactions carrying a stale fence through a current handle refuse with
  `STANDALONE_LEDGER_STALE_GENERATION` before the callback runs and leave rows
  unchanged. Nested awaited transactions refuse immediately with
  `STANDALONE_LEDGER_NESTED_TRANSACTION` using a per-call active context that
  ends with the transaction; the process-local waiter queue is keyed by the
  shared lease identity (dev:ino), bounded to 64 and refuses overload with
  `STANDALONE_LEDGER_OVERLOAD` without poisoning the handle. Close release
  always runs even if SQLite close throws.
- `scripts/standalone-ledger-owner.ts` holds reusable owner record, lease, lock
  and fence helpers. `scripts/standalone-state-lock.ts` extracts the existing
  PID-token lock helper from `scripts/standalone-install/host.ts` so host and
  ledger share it.
- `bench/hybrid/standalone/fencing-reference.mjs` uses the explicit
  `{ ownership: "unmanaged" }` seam because that synthetic reference fixture
  deliberately pauses and supersedes multiple processes while testing its own
  fence contract. It is not a production host path.

Not in this slice: a migration runner/ledger beyond owner schema version 1,
legacy SQLite operator import/digest/idempotence, operation conflict policy
beyond the existing workspace-edit identity refusal test assertion, JSONB
normalization parity, and a separate target authority decision.

### Durable wake and host scheduler (#458)

- `scripts/standalone-session-admission.ts` decouples wake scanning and the
  host wake timer from the optional observation capability. A host without
  `observation` now drains committed `admission:retry` and reserved recovery
  wakes; observation wakes remain inert rather than being consumed. Wake
  scheduling/rescan logic lives in `scripts/standalone-session-wake-scheduler.ts`
  to keep the admission module under the file-size limit. A one-shot
  timer is armed from fresh pending state after each drain for the next
  actionable wake rather than polling a full ledger transaction every second,
  new messages coalesce a scan, and transient sweep errors re-arm instead of
  leaving the timer dead.
- Added fault coverage for corrupt supported wake rows (bad token, kind/payload
  mismatch, extra payload field), observation retry backoff at the bounded 2 s
  cadence with an unknown receipt, and no-observation admission retry startup.
- Existing SIGKILL/accept/receipt/activation/race tests now close the parent
  ledger handle before a child process takes ownership, matching the new
  exclusive owner barrier; assertions are unchanged.

## Local checks (macOS arm64, Bun 1.4.4)

- `bun install --frozen-lockfile --ignore-scripts --offline` and
  `bun install --cwd runtime/opencode --frozen-lockfile --ignore-scripts --offline`:
  succeeded from cache.
- Focused Bun suite (`tests/standalone-workspace-ledger.test.ts`,
  `tests/standalone-workspace-ledger-barrier.test.ts`,
  `tests/standalone-workspace-ledger-owner.test.ts`,
  `tests/standalone-conversation-storage.test.ts`,
  `tests/standalone-session-jobs.test.ts`, `tests/standalone-wake-startup.test.ts`,
  `tests/standalone-session-routes.test.ts`, `tests/conversation-job-descriptors.test.ts`,
  `tests/standalone-install-host.test.ts`, `tests/standalone-joined-accounting.test.ts`,
  `tests/standalone-fetch.test.ts`, `tests/work-register.test.ts` and the four
  fencing-reference suites): 134 passed, 0 failed, 3949 assertions across 16 files
  (work-register: 5 passed).
- `bun run test:workers test/conversation-jobs.test.ts`: 11 passed.
- `python3 -B -m unittest discover -s bench/hybrid/standalone/pglite/vm`: 35 passed.
- `bun run check:strict-types`: 189 existing gold compiler diagnostics, no new debt.
- `bunx --no-install tsc -p tsconfig.tests.json --noEmit` and
  `bunx --no-install tsc -p tsconfig.worker-tests.json --noEmit`: passed.
- Scoped ESLint on changed/new files with `--max-warnings 0`: passed.
- `bun run check:file-size`, `bun run check:dry`, `bun run check:telemetry`,
  `bun run check:config`, `git diff --check`: passed.
- Local journal/controller/restore fixture tests are not portable on Darwin
  (missing `/usr/bin/flock` and `/private/tmp` fixture path, matching the
  existing PORT-0 boundary note); Linux replay is delegated to hosted CI.

## Hosted CI pending

- Linux PR CI `check` now invokes `tests/standalone-workspace-ledger-owner.test.ts`
  on the runner in the controller ownership step; the `guest-reset` job runs
  the same file on pinned Bun 1.4.5 after the intact `ledger-barrier`,
  `ledger-faults`, `ledger-eio` and `sqlite-full` controls. Guest initramfs
  profiles now stage `/usr/bin/flock` and its libraries so those profiles use
  the descriptor flock path rather than the PID-token fallback. Linux `flock`
  behavior, true two-process refusal/takeover and guest-reset results are
  pending hosted CI; the owner test runs on the runner, not inside the guest.
- Worker `test/conversation-jobs.test.ts` passed locally (11 tests); no
  dispatcher/Worker parity change was attempted.

## Limits and open questions

- Local Darwin exercises the PID-token fallback (including the checked-in
  live same-process token refusal test); the Linux `flock` branch is not
  locally executable. Physical power loss, abrupt guest resets, arm64 Linux,
  container/independent host and backup/restore with generation floor remain
  unproven; #456 stays negative.
- The owner lock is per ledger database (shared by handles in one process), not
  yet a host-wide conversation/Settings scope address. PGlite is still a
  projection fixture, not authority. Target authority (checked SQLite vs
  supported PostgreSQL), migration forward/backup, legacy SQLite import and
  JSON TEXT/JSONB contract remain open decisions.
- Generation parity is persisted on first mutating transaction; a read-only
  open/close does not advance the persisted record. A live process cannot hand
  over while another handle owns the database; stale-fence refusal is exercised
  through a current generation handle after close/reopen.
- No host-wide due-key discovery index, no lifetime cap/escalation for unresolved
  observations, no Worker/standalone dispatcher unification, and the ten
  unsupported job kinds remain refused by #487 ownership. `cancelQueuedAdmission`
  remains transaction-bound only when its caller supplies a transaction.
