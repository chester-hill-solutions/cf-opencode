# PORT-5b1-COMPAT · shared durable event contract and launch guard (#463)

**Base:** `7912e1dcf7073842d0a9fbfeff2c8e650f30304e` · **Branch:**
`delivery/463-event-contract-p0` · **Reviewed head:** `e7f60cc8dda6dd4cfc957e1631ccb85f36cc5934`
· **Fix commit:** `292b37f5e21f053eb8cce15eebda3b119051ee03` · **Date:** 2026-12-18 ·
**Scope:** bounded local P0 slice under #463/#481. Offline only; no live
provider, keys, network, pin change, deployment, roadmap gate or authority
change. #456/#455/#452 holds remain and the current store stays authoritative.

## What changed

- **Shared durable contract:** `src/durable-event-contract.ts` owns
  durable-envelope validation, supported v1/v2 versions, sequence/sync-marker
  checks and start-before-terminal ordering. Failures throw typed
  `DurableLogUnreplayable`. `durableUsageEvent`, `replayLogLocked`, the
  accounting-cutover log preview and fixture `checkLog` use it. Unknown prices
  still throw `UnknownUsagePriceError` and retain the unacknowledged cursor and
  hold. A non-user interruption remains a terminal fence with
  `terminalOutcome` unset, so stop confirmation stays unconfirmed.
- **Pinned v2 set:** derived and verified against `@opencode/schema` 2.4.2
  `DurableEventManifest.Durable`: `session.deleted`, `session.forked`,
  `session.instructions.updated`, `session.tool.success`,
  `session.tool.failed` are all accepted at version 2 and rejected at v1.
  A test fails if the installed schema manifest's v2 set or versions drift.
- **Reserved sequence gaps and sync markers (decision):** pinned OpenCode 2.4.2
  `reserveSequence` deliberately reserves sequence numbers for forks, imports
  and v1 migration. Product replay now requires strictly increasing, unique
  sequences greater than the cursor with unique event IDs, but allows forward
  reserved gaps (first event beyond 1, gaps between events). The final sync
  marker may be at or ahead of the last observed sequence (reserved tail or a
  fork marker when only seq 0 `session.forked` exists and is excluded after=0)
  and may never fall behind observed rows or the required watermark. Duplicate
  or non-increasing sequences, duplicate IDs, foreign sessions, rows after
  `log.synced`, malformed markers and malformed events still refuse. The
  fixture `checkLog` keeps its own exact contiguous transcript assertion for
  the bounded observation; `test/usage-ledger.test.ts` restored its genuine
  1,2,5,7,8 reserved-gap fixture as a regression.
- **Consecutive terminals (decision):** the first terminal still requires an
  explicit `session.execution.started` before it. Consecutive upstream
  terminals after that start are accepted, including shutdown-interrupted then
  restart-exhaustion `session.execution.failed` without a new start. Each
  terminal updates `terminalSeq` and `terminalOutcome`; terminals without any
  preceding start remain refused. Terminal-only suffixes are accepted only
  with a valid stored start fence.
- **Stored fences:** `startedSeq`, `terminalSeq`, `afterSeq` and
  `requiredWatermark` must be nonnegative safe integers and `sessionID` a
  nonempty string; malformed persisted fences throw `DurableLogUnreplayable`.
- **Accounting cutover:** the duplicate log reader in
  `src/conversation/accounting-cutover.ts` now uses `DurableLogValidator`,
  and tests cover unsupported versions and orphan terminals there.
- **Runtime launch guard:** `scripts/portability/runtime-guard.ts` reuses the
  compatibility matrix's `verifyMatrix`/`verifyGraph` (lock digest,
  installed package manifest versions, licenses, declared asset digests).
  `runtime/opencode/server.ts` runs it in the dependencies stage before
  importing OpenCode or Effect; drift exits 69 before readiness/session start.
  The guard does **not** hash installed package file contents and the runtime
  graph declares no assets; replacing package files with intact manifests and
  lock would pass, so the claim is narrowed to lock/manifest/declared-asset
  drift. Tests cover default/explicit root, package/lock drift, matrix/asset
  failure, and a spawned server exit 69 for an SDK version mismatch.
- **Image input tracking:** `scripts/qualify-conversation-images.ts`,
  `.github/workflows/ci.yml` and `.github/workflows/image.yml` now track
  `scripts/portability` / `scripts/portability/**` so the guard/matrix files
  copied by `Dockerfile` trigger transition checks and rebuilds.
- **Probe/docs:** `bench/hybrid/standalone/event-contract.md` records the
  contract, per-profile guard coverage and limits; the compatibility probe
  reads the runtime `@opencode/sdk` row explicitly alongside
  client/server/schema/plugin/util.

### Files

`src/durable-event-contract.ts` (new) · `src/usage.ts` ·
`src/conversation/usage.ts` · `src/conversation/accounting-cutover.ts` ·
`scripts/portability/packages.ts` · `scripts/portability/runtime-guard.ts`
(new) · `scripts/qualify-conversation-images.ts` · `.github/workflows/ci.yml` ·
`.github/workflows/image.yml` · `runtime/opencode/server.ts` ·
`runtime/opencode/tsconfig.json` · `tsconfig.json` · `Dockerfile` ·
`.dockerignore` · `bench/hybrid/standalone/event-contract.mjs` ·
`bench/hybrid/standalone/event-contract.test.ts` ·
`bench/hybrid/standalone/event-contract.md` ·
`bench/hybrid/standalone/portable-opencode-verify.mjs` ·
`bench/hybrid/standalone/verify-portable-container.mjs` ·
`bench/hybrid/standalone/verify-portable-linux.mjs` ·
`tests/durable-event-contract.test.ts` (new) · `test/durable-event-contract.test.ts`
(new) · `tests/runtime-guard.test.ts` (new) · `tests/usage.test.ts` ·
`tests/settings-reservations.test.ts` · `test/usage-ledger.test.ts` ·
`test/provider-broker.test.ts` · `test/accounting-cutover.test.ts` ·
`test/helpers/slack-retrieval.ts` · `test/helpers/qualification-ledger.ts` ·
`test/slack-reviewed-draft-episode.test.ts` ·
`scripts/baselines/lint-ratchet.json` (tightened usage/accounting-cutover
identities only) · `TODO.md`.

## Local checks (Darwin arm64, Bun 1.4.4 unless noted)

- `bun --no-env-file --no-install test bench/hybrid/standalone/event-contract.test.ts`
  — **3 passed, 45 assertions** (~51 s). Native direct host: runtime SDK 2.4.2
  checked; cursor 5 → 11, one provider entry through post-restart suffix read;
  raw effects 1/1/0, controlled 1/0/0; cancellation compatibility still
  **blocked** with late callback. Light workerd: cursor 5 → 19; mismatched SDK
  refused before either launch.
- `bun test tests/usage.test.ts tests/durable-event-contract.test.ts
  tests/portability-packages.test.ts tests/runtime-guard.test.ts
  tests/settings-reservations.test.ts tests/work-register.test.ts` —
  **38 passed, 2328 assertions** (includes 5 register tests and 3
  runtime-guard tests).
- `bun --no-env-file --no-install test runtime/opencode/options.test.ts` —
  **14 passed, 51 assertions**.
- `bun test tests/conversation-images.test.ts` — **4 passed, 39 assertions**.
- `bun run test:workers test/usage-sources.test.ts test/session-unreplayable.test.ts
  test/usage-ledger.test.ts test/durable-event-contract.test.ts
  test/accounting-cutover.test.ts test/provider-broker.test.ts
  test/turn-stop-observation.test.ts test/slack-commands.test.ts` —
  **75 passed across 8 files**.
- **Reviewer full Worker rerun:** `bun run test:workers` — **200 test files
  passed, 1812 tests passed (exit 0)** on the reviewed feature before this fix
  commit's added tests.
- `bun run typecheck` — passed (root, tests, worker tests, UI, qualification
  projects and runtime/opencode).
- `bun run check:strict-types` — passed, 189 existing diagnostics, no new debt.
- Scoped ESLint on changed TypeScript/MJS files — **0 errors**; remaining
  warnings are existing baseline identities.
- `bun run check:lint-ratchet` — passed, **1689 files / 865 existing
  identities**, no new debt (tightened stale `usage.ts` and
  `accounting-cutover.ts` allowances only).
- `bun --no-env-file --no-install scripts/portability/boundaries.ts` — worker
  411 / portable **147** / guest 23 / admission **137** files, 0 violations;
  40 declaration files, 0 violations.
- `bun run check:dry`, `check:telemetry`, `check:file-size`, `check:config`,
  `check:tenancy-boundaries`, `git diff --check` — all passed.
- Frozen installs were cache-backed (`bun install --frozen-lockfile
  --ignore-scripts --offline`) for root, runtime/opencode and
  bench/hybrid/harness; no lock or pin changed.

## Limits and open items

- **Cancellation remains blocked:** pinned OpenCode 2.4.2 late `once` still
  resumes the interrupted synthetic callback (raw 1/1/0). No revocation or
  zero-late-effect trace is claimed.
- **Profiles are not equivalent:** direct native exercises fixture preflight and
  the server startup guard. Light workerd runs fixture preflight and SDK checks
  but not `server.ts` or light cancellation. Container coverage is wired into
  `Dockerfile`/`.dockerignore`/staging lists/workflow paths and `server.ts`,
  but the image was **not rebuilt or run**; Linux image digest remains a
  reference; Stow-backed and in-image staging were not exercised.
- **Guard scope:** checks matrix shape, lock SHA-256, dependency keys, installed
  manifest versions/licenses and declared asset digests. The runtime graph has
  no declared assets and package file contents are not hashed, so a file swap
  preserving manifests/lock is outside this guard.
- **Durability scope:** fail-closed preflight/replay checks only; no
  machine-loss, host-crash, upstream invalidation or provider settlement proof.
  No Cloudflare bindings, dependencies, credentials, spending or deployment.
- **#456/#455/#452 holds remain** and current store authoritative; no roadmap
  gate or authority change.

## Next action and done-when

Next: parent reviews the fix commit and runs exact-head Linux PR CI; then
(separately) run the same contract against the pinned Linux image and
Stow-backed path with a deliberate package mismatch; keep cancellation blocked
until a raw zero-late-effect trace exists.

Done when: pinned v2 schema drift, unsupported/future versions, duplicate or
non-increasing rows, malformed events/fences, markers behind rows and orphan
terminals fail closed while valid reserved fork/import/migration gaps,
consecutive upstream terminals and stored-fence suffixes replay; runtime
lock/manifest drift exits 69 before session creation in direct native and is
wired for container startup; light checks the runtime `@opencode/sdk` row;
all local checks pass with the remaining upstream/cancellation/image/guard
limits recorded without widening authority.
