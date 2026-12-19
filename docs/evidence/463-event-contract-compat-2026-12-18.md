# PORT-5b1-COMPAT · shared durable event contract and launch guard (#463)

**Base:** `0a6a296e3785431ca9f18542876a914a95203b1f` · **Branch:**
`delivery/463-event-contract-p0` · **Date:** 2026-12-18 · **Scope:** bounded
local P0 slice under #463/#481. Offline only; no live provider, keys, network,
pin change, deployment, roadmap gate or authority change. #456/#455/#452 holds
remain and the current store stays authoritative.

## What changed

- **Shared durable contract:** `src/durable-event-contract.ts` now owns
  durable-envelope validation, the supported v1/v2 version set (v2 for
  instructions updated and tool success/failure), contiguous unique sequence
  and sync-marker checks, and explicit start-before-terminal execution ordering.
  Failures throw typed `DurableLogUnreplayable`. `durableUsageEvent` and
  `replayLogLocked` use it; the fixture `checkLog` uses the same validator.
  Unknown prices still throw `UnknownUsagePriceError` and retain the
  unacknowledged cursor/hold. A non-user interruption remains a terminal fence
  with `terminalOutcome` unset (stop remains unconfirmed), preserving the
  existing stop-observation boundary rather than widening interruption meaning.
- **Runtime launch guard:** `scripts/portability/runtime-guard.ts` reuses the
  compatibility matrix's `verifyMatrix` and `verifyGraph` (lock digest,
  installed versions, licenses/assets). `runtime/opencode/server.ts` runs it in
  the dependencies stage before importing OpenCode or Effect; `verifyGraph`
  now accepts an explicit install root. `Dockerfile` and `.dockerignore`
  carry the guard/matrix/checker into the image, and the container/Linux/standalone
  verifier staging lists include them. The compatibility probe now reads the
  runtime `@opencode/sdk` row explicitly alongside client/server/schema/plugin/util.
- **Fixtures and tests:** existing replay fixtures gained the durable version
  and contiguous sequences the contract now enforces. New pure tests cover
  unsupported/future versions, version/type drift, gap/duplicate/order, sync
  marker rules, terminal-only/ordering, and non-user interruption. New Worker
  replay tests cover future version rejection, gap and post-sync rows,
  terminal-only suffix rejection/acceptance with stored start, and shutdown
  interruption fencing. New guard tests prove package/lock drift fails.
- **Docs:** `bench/hybrid/standalone/event-contract.md` records the shared
  validator, guard behavior and per-profile coverage.

### Files

`src/durable-event-contract.ts` (new) · `src/usage.ts` ·
`src/conversation/usage.ts` · `scripts/portability/packages.ts` ·
`scripts/portability/runtime-guard.ts` (new) · `runtime/opencode/server.ts` ·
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
`test/provider-broker.test.ts` · `test/helpers/slack-retrieval.ts` ·
`test/helpers/qualification-ledger.ts` · `test/slack-reviewed-draft-episode.test.ts` ·
`scripts/baselines/lint-ratchet.json` (tightened usage.ts entries only) ·
`TODO.md`.

## Local checks (Darwin arm64, Bun 1.4.4 unless noted)

- `bun --no-env-file --no-install test bench/hybrid/standalone/event-contract.test.ts`
  — **3 passed, 45 assertions** (61.7 s). Native direct host: versions match
  including runtime SDK 2.4.2; replay cursor 5 → 11, one provider entry through
  post-restart suffix read; raw effects 1/1/0, controlled 1/0/0;
  cancellation compatibility still **blocked** with late callback. Light
  workerd: cursor 5 → 19, history/usage match after eviction. Mismatched SDK
  refused before either launch.
- `bun test tests/usage.test.ts tests/durable-event-contract.test.ts
  tests/portability-packages.test.ts tests/runtime-guard.test.ts
  tests/settings-reservations.test.ts tests/work-register.test.ts` —
  **33 passed, 2212 assertions** (includes 5 register tests).
- `bun --no-env-file --no-install test runtime/opencode/options.test.ts` —
  **14 passed, 51 assertions**; `node bench/hybrid/harness/verify.mjs` — passed
  (ordinary light harness outside the event-contract replay).
- `bun run test:workers test/usage-sources.test.ts test/session-unreplayable.test.ts
  test/usage-ledger.test.ts test/durable-event-contract.test.ts
  test/accounting-cutover.test.ts test/provider-broker.test.ts
  test/turn-stop-observation.test.ts test/slack-commands.test.ts` —
  **71 passed across 8 files** (includes the 4 new product-contract tests).
- Additional Worker follow-ups: `test/qualification-ledger.test.ts` and
  `test/slack-reviewed-draft-episode.test.ts` — **2 files, 3 passed** after
  updating their fixtures to version 1/contiguous sequences; the broader
  `bun run test:workers` run before those fixture repairs recorded **197
  files passed / 3 failed (1808 passed / 4 failed tests)** with the same two
  fixture failures plus an `auth-foundation.test.ts` 5 s timeout under load.
  `bun run test:workers test/auth-foundation.test.ts` passed **71/71** in
  isolation (31.9 s); a clean full-suite rerun was not scheduled.
- `bun run typecheck` — passed (root, tests, worker tests, UI, qualification
  projects and runtime/opencode).
- `bun run check:strict-types` — passed, 189 existing diagnostics, no new debt.
- Scoped ESLint on changed TypeScript/MJS files — **0 errors**; remaining
  warnings are existing baseline identities (new shared module and guard have
  none after extraction).
- `bun run check:lint-ratchet` — passed, 867 existing identities, no new debt
  (only the `src/conversation/usage.ts` stale allowance was tightened).
- `bun --no-env-file --no-install scripts/portability/boundaries.ts` — worker
  411 / portable 146 / guest 23 / admission 136 files, 0 violations; 40
  declaration files, 0 violations.
- `bun run check:dry`, `check:telemetry`, `check:file-size`, `check:config`,
  `check:tenancy-boundaries` — all passed.
- `git diff --check` — passed.
- Frozen installs were cache-backed (`bun install --frozen-lockfile
  --ignore-scripts --offline`) for root, runtime/opencode and
  bench/hybrid/harness; no lock or pin changed.

## Limits and open items

- **Cancellation remains blocked:** the pinned OpenCode 2.4.2 late `once` reply
  still resumes the interrupted synthetic callback (raw 1/1/0). This slice does
  not claim revocation or a zero-late-effect trace.
- **Profiles are not equivalent:** direct native exercises fixture preflight and
  the server startup guard. Light workerd runs the fixture preflight and SDK
  version checks but does not run `server.ts` or light cancellation. Container
  coverage is wired into `Dockerfile`/staging lists and `server.ts`, but the
  image was **not rebuilt or run**, Linux image digest remains a reference, and
  Stow-backed/ordinary Stow driver and in-image staging were not exercised.
- **Durability scope:** guard and contract are fail-closed preflight/replay
  checks only; no machine-loss, host-crash, upstream invalidation or provider
  settlement proof. No Cloudflare bindings, dependencies, credentials, spending
  or deployment were added.
- **#456/#455/#452 holds remain** and current store authoritative; no roadmap
  gate or authority change.

## Next action and done-when

Next: independent review and exact-head Linux PR CI; then (separately) run the
same contract against the pinned Linux image and Stow-backed path, including a
deliberate package mismatch, and keep cancellation qualification blocked until
a raw zero-late-effect trace exists.

Done when: unsupported/future durable version, gap, terminal-only ordering and
sync-marker cases fail closed in product replay and fixture; runtime package/lock
drift fails before server session creation in direct native and is wired for
container startup; light preflight checks the runtime `@opencode/sdk` row;
worker/Bun/contract checks and quality gates pass locally with the remaining
upstream/cancellation/image limits recorded without widening authority.
