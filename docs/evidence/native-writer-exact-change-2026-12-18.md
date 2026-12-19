# Native writer exact-change proof and Stow policy (#485 / #464)

Base: `7912e1dcf7073842d0a9fbfeff2c8e650f30304e` on
`delivery/485-stow-publish-p0` (2026-12-18). Synthetic local evidence only:
no deployment, hosted CI, Linux/QEMU run, machine loss, production signer or
custody claim, and no gate or authority transition. #456/#455/#452/#459/#475
holds remain in force; the current store remains authoritative.

## Scope

`PORT-5b3-EXACT-CHANGE` closes a gap between the isolated writer capture and
its settlement proof without adding a second writable authority or changing
Worker/store defaults:

- **One shared native-edit policy.** [`src/native-writer-edits.ts`](../../src/native-writer-edits.ts)
  extracts and owns the proof-edit policy previously duplicated between
  [`scripts/native-workspace-writer.ts`](../../scripts/native-workspace-writer.ts)
  and [`native-writer-settlement.ts`](../../src/conversation/native-writer-settlement.ts):
  strict edit keys, relative ASCII path syntax and protected-path refusal,
  grant membership and uniqueness, delete/upsert shape, boolean executable bit,
  binary byte arrays (`0..255`), 32-change, 256 KiB per-file and 1 MiB total
  limits. It returns normalized edits and a canonical order-independent
  `editsSHA256` over the exact changes.
- **Exact-change proof binding.** A native publication proof now carries
  `editsSHA256`. Settlement recomputes the normalized exact edits and rejects a
  missing or changed digest before any Stow call, for both publish and discard
  decisions, and when metering usage. Failure proofs carry a bounded top-level
  `reason` token; missing or malformed reasons fail closed.
- **Explicit refusal reasons before publication.** Captured-edit verification in
  [`bench/hybrid/vm/run.ts`](../../bench/hybrid/vm/run.ts) tags policy failures
  with stable codes while preserving existing messages. Native writer
  settlement maps them to explicit reasons (`escaped_path`,
  `unsupported_metadata`, `symlink_not_supported`, `size_limit`,
  `path_outside_grant`, `invalid_workspace_delta`) and reports a guest export
  failure (symlink/hardlink/unsupported mode/oversize) as
  `workspace_export_refused` rather than a generic test failure. Rejected
  output publishes nothing and preserves the old head and caller bytes.
  Rename remains an explicit delete plus upsert (no first-class rename field).
- **Joined fixture stale-handle publication guard.**
  [`joined-p0-proof.mjs`](../../bench/hybrid/standalone/joined-p0-proof.mjs) now
  drives the scoped workspace edit tool through the retired production ledger
  handle after generation takeover. Counters prove the stale scoped edit is
  refused once in the ledger claim transaction
  (`StandaloneLedgerStaleGenerationError`) with zero workspace fetches and zero
  guarded Stow puts, and a separate direct `staleHandle.effect` guard is
  counted before its Stow-put callback (zero callbacks/writes, head unchanged).
  The joined fixture records `stalePublishRejected: true` and the exact
  `stalePublishBoundary` counters.
- **Revision-contract refusal classification.**
  [`run.ts`](../../bench/hybrid/vm/run.ts) now classifies revision-contract
  rejection explicitly: contract file-count/total-byte limit failures map to
  `size_limit`, while other contract failures (for example a delete/upsert
  file-directory collision) map to `invalid_workspace_delta`; both still fail
  closed before publication with the existing error message.

## Files

- `src/native-writer-edits.ts` (new policy/normalization/digest module)
- `src/conversation/native-writer-settlement.ts`
- `scripts/native-workspace-writer.ts`
- `bench/hybrid/vm/run.ts`
- `bench/hybrid/harness/native-writer-runner.ts`
- `bench/hybrid/standalone/joined-p0-proof.mjs`
- `bench/hybrid/harness/public-writer-verify.mjs`
- `bench/hybrid/harness/writer-verify.mjs`
- `bench/hybrid/standalone/portable-opencode-verify.mjs`
- `bench/hybrid/standalone/verify-portable-container.mjs`
- `bench/hybrid/standalone/verify-portable-linux.mjs`
- `bench/hybrid/storage/native-writer-exact-change.test.mjs` (new Node test)
- `tests/native-workspace-writer.test.ts`
- `tests/joined-p0-recovery.test.ts`
- `test/native-writer-settlement.test.ts`
- `test/hybrid-native-recovery.test.ts`
- `test/turn-native-writer.test.ts`

## Local verification

Commands run from the repository root with cache-backed dependencies
(`bun install --frozen-lockfile` for root and `runtime/opencode`, plus the
lock-matched storage fixture packages copied from the local Bun cache; the
Stow fixture package was not fetched from the network):

```sh
bun --no-env-file --no-install test tests/native-workspace-writer.test.ts \
  tests/joined-p0-recovery.test.ts tests/ledger-workspace-lifetime.test.ts \
  tests/work-register.test.ts tests/managed-stow.test.ts tests/managed-stow-authority.test.ts
bun --no-env-file --no-install run test:workers \
  test/native-writer-proof-store.test.ts test/native-writer-settlement.test.ts \
  test/turn-native-writer.test.ts test/hybrid-native-recovery.test.ts \
  test/workspace-file-tools.test.ts --maxWorkers=1
node --test bench/hybrid/storage/native-writer-exact-change.test.mjs \
  bench/hybrid/storage/workspace.test.mjs bench/hybrid/storage/workspace-cancel.test.mjs \
  bench/hybrid/storage/workspace-release.test.mjs
```

Observed locally (Darwin arm64, Bun 1.4.4):
- Focused Bun suite: 25 pass, 0 fail (2,250 expect calls) across 6 files,
  including the new joined stale-handle publication refusal with exact
  claim/fetch/put boundary counters and the 9-case native writer suite (73
  expect calls) with explicit `workspace_export_refused` mapping coverage, a
  real >32-change refusal, a distinct non-size revision-contract refusal
  (`invalid_workspace_delta`), writer-level `editsSHA256` binding, and direct
  deterministic/order-independent digest assertions.
- Focused Worker suite: 28 pass, 0 fail across 5 files (`--maxWorkers=1`).
- Focused Node storage suite: 35 pass, 0 fail, 0 skipped across 4 files,
  including 3 new cases: metadata/symlink/escape/size/binary/rename/delete
  policy refusal with zero writes and unchanged head, two native writers on one
  base with one head and stale conflict, and read-only inspection/replay of a
  committed publication.
- `bunx tsc -p tsconfig.tests.json --noEmit` and
  `bunx tsc -p tsconfig.worker-tests.json --noEmit` clean.
- `bun run check:strict-types`: 189 existing gold diagnostics, no new debt
  (after local probe generation).
- Scoped ESLint on all changed files: 0 errors, 0 warnings.
- `node scripts/check-lint-ratchet.mjs`: 1,686 files / 868 identities, no new
  debt. `node scripts/check-dry.mjs`: 51/30 clones, 433/270 duplicated lines.
  `node scripts/check-telemetry.mjs`: 8 spans / 38 events.
  `node scripts/check-file-size.mjs`: 4 existing files over 800 lines, no
  growth. `bun run check:config`: configs agree.
  `bun run check:tenancy-boundaries`: 442 files, 0 violations.
  `git diff --check` clean; `bun test tests/work-register.test.ts`: 5 pass, 0 fail
  (2,105 expect calls).

## Limits and open decisions

- **Synthetic/local only.** No deployed or hosted host, Linux/QEMU guest,
  independent signer/custody, machine loss, or whole-host power-loss proof.
  The VM launcher itself is not executed here; capture policy is tested at the
  proof-envelope boundary and Stow policy at the in-memory Stow API. Source
  provenance manifests now hash `src/native-writer-edits.ts` alongside the
  existing native writer policy/settlement files; product manifests already
  walk all of `src`. #456/#455/#452/#459/#475 holds remain.
- **Proof format tightening.** Passed native proofs must now carry
  `editsSHA256`; failed proofs must carry a bounded top-level `reason`. Older
  proofs without them refuse closed at settlement instead of being accepted.
  This is a local synthetic proof-format tightening; no compatibility shim was
  added because no live deployed proof store is claimed.
- **Rename/symlink/metadata policy is a documented refusal matrix, not new
  capability.** Rename remains delete+upsert; symlink/hard-link modes, extra
  metadata/ownership/ACL fields, escapes and oversized files are refused. The
  Stow manifest still carries only path/blob/size/mode and its own
  `outputFilesSHA256` witness; `editsSHA256` is proof-level exact-change
  evidence and was deliberately not added to Stow's runtime schema.
- **Remaining #485 work.** No first-class rename/diff UI, persisted reviewable
  candidate change-manifest record beyond immutable Stow revisions/proofs,
  explicit reconcile/abandon UX beyond discard, real isolated Linux/VM run
  integrated with the product session, or Stage-1 external push/PR handoff
  (#804). The joined stale-handle test is fixture-level over the production
  ledger fence, not a standalone product composer admission matrix.

## Next and done-when

- **Next:** parent owns exact-head review/PR/CI; after merge, verify on main.
  Subsequent #485 slices remain: persisted bounded candidate change manifest
  readable through Review, exact-revision Review/export/clean restore on real
  Stow, and integrated isolated execution under #483/#466/#464 prerequisites.
- **Done when:** a verified native publication proof binds the exact normalized
  change set and refuses metadata/symlink/escape/size/policy violations before
  Stow publication with the old head intact; two writers on one base yield at
  most one new head; a committed receipt survives read-only inspection and
  replay; and a stale ledger handle cannot publish through the joined workspace
  path.
