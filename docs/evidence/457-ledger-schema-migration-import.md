# #457 checked-ledger schema metadata, migration adapter and versioned legacy SQLite import

Date: 2026-12-19. Base: `a81ac599fdb89a688e5e90283458351bdd314979` (rebased
from `34b1d7cbbac93719d1df798aa8f755e2d617f05b` after #829). Branch:
`delivery/457-migration-adapter-p0`, PR #831 (reviewed head `f14b848`;
this review follow-up commit is local pending push). Parent owns PR
creation and review.

This is a bounded local/portable slice only. **#456 remains a hard authority
hold** and the current store remains authoritative. No Cloudflare binding,
surface, deployment, credential, spending, roadmap gate, production
migration/backup path or authority transfer changed. PGlite remains a
projection/fixture and was not modified. Hosted CI run 50436546803 failed on
the new bundled source list and missing guest/portable staging copies; those
manifests and the two independent review rounds' hardening are included on
this branch. Hosted CI is pending on the latest head.

## What changed

### Durable schema metadata and checked migration adapter

- `scripts/standalone-ledger-schema.ts` adds hidden schema metadata alongside
  the existing hidden owner record under the existing reserved prefix:
  `\u0001standalone-ledger:schema` (`{"schemaVersion":1}`), migration receipts
  `\u0001standalone-ledger:migration:<id>`, and the single legacy import record
  `\u0001standalone-ledger:import`. Open validates strict record shapes and
  consistency before any write. Unknown/future/malformed schema metadata,
  malformed receipts, missing schema behind a receipt/import and unknown
  reserved keys refuse with database bytes and mode unchanged. Metadata stays
  hidden from transaction `get/list` and cannot be used as user keys.
- Existing schema-v1/legacy databases (kv table only, no schema metadata) still
  open and read without mutating bytes; a normal mutation persists schema
  metadata in the same transaction as owner metadata, and provisioning writes
  the schema record. `scripts/standalone-workspace-ledger.ts` exposes
  `migrate(options)` and `importLegacyFixture(options)` on an opened ledger.
  Both reuse the existing serialized checked transaction queue (64 waiters),
  exclusive owner lease, generation fence/stale refusal, nested refusal,
  poisoned-handle commit-uncertainty and post-commit directory fsync barrier.
- `scripts/standalone-ledger-migration.ts` defines deterministic migration IDs
  and SHA-256 digests, digest-conflict refusal before any step applies, one
  atomic checked transaction per step, and durable migration receipts. A
  failed or interrupted step rolls back its rows/receipt; earlier committed
  steps leave a resumable marker so replay skips them and never duplicates
  rows. The built-in registry currently holds `0001-schema-metadata`
  (`5a1e7fb1b2f4fceb69aa238355730b3e239b36b61eb04781efcf86007067c67d`).
  `setStandaloneLedgerMigrationStepsForTests` is the explicit test-only seam;
  production code reads no environment switches. Unknown/future receipt IDs
  outside the active migration registry are refused on open and before any
  migrate write; known-receipt digest conflicts still refuse in migrate.
- Schema checks require BINARY key/index collation on checked ledgers and
  fixtures, rejecting `COLLATE NOCASE`/other key collations before writes.
  Metadata/owner queries use explicit `COLLATE BINARY`, and reserved prefixes
  are rejected case-insensitively as defense in depth in user keys and fixture
  rows so uppercase variants cannot escape metadata isolation.
- Explicit versioned legacy SQLite fixture import accepts only
  `fixtureVersion: 1`, an absolute normalized path that is not the destination
  database, and a private, owned, regular, unaliased source file with no
  SQLite sidecars. It opens the source readonly, validates `delete` journal
  mode, `quick_check`, the exact `kv` table/column shapes with no extra
  objects, bounded row/key/value/total/file sizes, valid JSON text and no
  reserved keys, and computes a canonical SHA-256 digest over ordered raw rows
  with optional `expectedDigest` pin. Import applies all raw rows, the import
  record and schema metadata in one checked transaction and verifies exact
  destination rows before commit. An empty destination is required; an
  identical replay (fixture version, digest, row count and exact raw rows) is
  skipped without writing, while a different import, tampered destination or
  non-empty destination without an import record is refused.
- Fixture opening is descriptor-based: the immediate parent directory must be
  an owned, private, real directory; the source is opened once with
  `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` so FIFOs, sockets and devices reject
  promptly, validated by `fstat` (including dev/ino equality with the
  destination database, not only path string equality), read boundedly
  from that descriptor and copied to a private 0600 temporary file before
  SQLite opens the copy. Sidecar absence is checked for `-journal`, `-wal` and
  `-shm`; SQLite opens the copy readonly with `PRAGMA trusted_schema = OFF`,
  validates `PRAGMA table_xinfo(kv)` for exactly the two visible expected
  columns (refusing generated/hidden columns), checks BINARY collation and
  `quick_check`, and computes the canonical digest over ordered raw rows.

### Portability, guest and CI staging manifests

- `scripts/portability/licenses.ts` now reviews the two new bundled
  first-party sources (`scripts/standalone-ledger-schema.ts` and
  `scripts/standalone-ledger-migration.ts`) and reports the dynamic count
  (`[bundle] 7 first-party sources`), with `node:os` reviewed as a platform
  builtin for private-copy fixture staging. `tests/portability-offline.test.ts`
  supplies both in its synthetic graph so the external-runtime and
  storage-graph-change assertions remain reachable.
- `bench/hybrid/standalone/pglite/vm/pack.sh` stages both modules in all three
  guest branches (`journal-dir`/`ledger-barrier`/`journal-owner`/`transfer`,
  `ledger-faults`, `ledger-eio`); `bench/hybrid/standalone/pglite/restore/sealed.ts`
  includes both in the fixed receiver tar list.
- `bench/hybrid/standalone/verify-portable-container.mjs`,
  `bench/hybrid/standalone/verify-portable-linux.mjs` and
  `bench/hybrid/standalone/portable-opencode-verify.mjs` include both modules
  in every source-manifest and staged-source list that lists the existing
  ledger owner/state-lock/workspace-ledger modules. `product-source.mjs` needs
  no change: its callers pass those base paths into `productManifestPaths`
  and the container stages `SOURCE_FILES`.

### Tests

- `tests/standalone-workspace-ledger-migration.test.ts`,
  `tests/standalone-workspace-ledger-import.test.ts` and shared
  `tests/standalone-ledger-migration-fixture.ts` (16 tests: 9 migration and
  7 import): read-only-unchanged
  legacy open then migrate once, normal mutation metadata, future/malformed/
  inconsistent schema refusal, step-failure rollback and resumed replay without
  duplicates, real child process SIGKILL during migration apply with rollback
  and exact-once replay, post-commit barrier failure leaving complete-or-absent
  committed rows with a poisoned handle and replay skipped (not rolled back),
  stale owner fence for migrate/import through a current handle, NOCASE ledger
  refusal, case-insensitive reserved-key rejection, unknown future migration
  receipt refusal, exact raw row preservation and reopen, fixed canonical digest
  literal with reordered-insertion equality, idempotent sequential and
  concurrent import, conflict/tamper/non-empty refusal, wrong path/symlink/
  hardlink/exposed mode/exposed or symlink parent/generated-column/NOCASE
  collation/extra table/all three sidecar suffixes/malformed/oversized source
  refusal, FIFO/non-regular source prompt refusal without destination writes,
  descriptor path-swap protection, same-inode destination alias refusal, SQLite
  trigger rollback and post-commit import barrier failure.
- `tests/standalone-workspace-ledger-owner.test.ts` now selects the exact
  `OWNER_KEY` row because schema metadata is a second hidden metadata row under
  the same prefix; assertions are unchanged.

## Local checks (macOS arm64, Bun 1.4.4, SQLite 3.54.0)

- `bun install --frozen-lockfile --ignore-scripts --offline` and
  `bun install --cwd runtime/opencode --frozen-lockfile --ignore-scripts --offline`:
  succeeded from cache.
- Focused Bun suite
  (`tests/standalone-workspace-ledger.test.ts`,
  `tests/standalone-workspace-ledger-barrier.test.ts`,
  `tests/standalone-workspace-ledger-owner.test.ts`,
  `tests/standalone-workspace-ledger-migration.test.ts`,
  `tests/standalone-workspace-ledger-import.test.ts`,
  `tests/standalone-conversation-storage.test.ts`,
  `tests/standalone-session-jobs.test.ts`,
  `tests/standalone-wake-startup.test.ts`,
  `tests/standalone-session-routes.test.ts`,
  `tests/standalone-settings-authority.test.ts`,
  `tests/standalone-install-host.test.ts`,
  `tests/standalone-install-release.test.ts`,
  `tests/standalone-joined-accounting.test.ts`,
  `tests/standalone-fetch.test.ts`, `tests/work-register.test.ts`):
  146 passed, 0 failed, 3828 `expect()` calls across 15 files (work-register 5
  with 2137 assertions); migration/import alone: 16 passed, 196 assertions.
- `bun run test:workers test/conversation-jobs.test.ts`: 11 passed.
- `bun --no-env-file --no-install test tests/portability-offline.test.ts
  tests/portability-boundaries.test.ts`: 20 passed, 61 assertions. A real
  compiled metafile audited through `auditBundle` reported
  `[bundle] 7 first-party sources, MIT, no npm runtime dependency` with no
  external runtime dependency. `bun --no-env-file --no-install
  scripts/portability/check.ts` passed the root, guest, harness, PGlite and
  vector graphs plus boundary and standalone health checks on Darwin (the
  storage graph's uncached `stow-s3` package was unavailable offline);
  `scripts/portability/offline.ts` reached the frozen graph inspection and
  stops at Darwin's missing network-guard compiler, so the full Linux cold-start
  compile remains for hosted CI.
- `python3 -B -m unittest discover -s bench/hybrid/standalone/pglite/vm`:
  38 tests OK; `bash -n bench/hybrid/standalone/pglite/vm/pack.sh` and a Bun
  build check of `restore/sealed.ts` passed; PGlite `commit-pair`/`probe`
  fixtures: 6 passed, 3 Linux skips.
- `bun run check:strict-types` after probe builds: 189 existing gold compiler
  diagnostics, no new debt.
- `bunx --no-install tsc -p tsconfig.tests.json --noEmit` and
  `bunx --no-install tsc -p tsconfig.worker-tests.json --noEmit`: passed.
- Scoped ESLint on changed/new files with `--max-warnings 0`: passed.
- `bun run check:lint-ratchet`: 1696 files, 865 existing identities, no new
  debt. `bun run check:dry`: unchanged `40/clones 51`, `40/duplicatedLines 433`,
  `50/clones 30`, `50/duplicatedLines 270`. `bun run check:telemetry`,
  `bun run check:file-size` (4 existing files, no growth),
  `bun run check:config` (configs agree), `bun run check:tenancy-boundaries`
  (443 files, 14 legacy sites, 0 violations) and `git diff --check`: passed.

## Limits and open decisions

- Local fixture/production-seam slice only. #456 reset losses remain a hard
  hold; current store authoritative; no production migration, backup/forward
  path, authority transfer or storage switch.
- Migration steps model checked `kv` data/metadata changes; DDL-changing
  migrations are not modeled, and the registry currently contains only the
  baseline schema-metadata step (no down/rollback migration).
- Legacy import is explicit and single-shot into an empty or identical ledger:
  no merge, overwrite or multi-fixture import; fixture v1 is the checked `kv`
  table with raw JSON text values, BINARY key collation, no generated/hidden
  columns and an owner-only immediate parent directory. No encrypted or
  remote/D1/Postgres import. Post-commit barrier failure is commit-complete-or-
  absent with a poisoned handle and skipped replay, not rollback. A hard kill
  during import before the `finally` cleanup can leave a private 0600 temporary
  copy under `os.tmpdir()`; normal errors and successful imports remove it.
- Linux `flock` branch, hosted PR/main CI, physical host loss, arm64,
  independent host/restore and PGlite/PostgreSQL JSONB parity remain unproven
  or pending. PGlite fixture parity was intentionally not expanded.

## Next

- Parent reviews this branch and runs hosted CI. Storage decides the
  subsequent schema migration/backup/forward contract after #456 and before
  #458/#459 integration; keep #456 hold and current authority until then.

## Done when

- Checked ledger opens legacy DBs without mutation, rejects future/malformed
  schema before writes, applies digest-pinned migrations exactly once across
  interruption/SIGKILL/barrier failure with stale-fence refusal, and imports a
  validated version-1 legacy fixture exactly once with rollback on failure;
  focused suites and local quality gates pass without claiming #456 or
  authority transfer.
