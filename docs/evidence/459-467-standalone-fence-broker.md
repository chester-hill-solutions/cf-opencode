# #459 / #467 standalone fence and broker accounting slice

Date: 2026-12-18. Branch: `delivery/459-467-broker-accounting-p0`.
Base: `0a6a296e3785431ca9f18542876a914a95203b1f` (includes #811, #819 and #820).
Scope: local portable slice only. No deployment, credentials, paid calls, Cloudflare
surface, roadmap gate or authority transfer. #456 remains the hard authority hold
and the current store remains authoritative.

## Gap addressed

The shared reservation/usage handlers and SQLite Settings fixture accepted every
request without a durable generation, while #819 now owns a durable checked-ledger
owner generation and fence. A request from a retired activation could therefore
still reserve, settle or release a hold if it reached the current storage handle.
Admission now binds Settings calls to both the durable ledger generation and a
live per-activation token, and the checked ledger's `current` predicate rolls back
or refuses before commit when that activation retires. #467 also required
provider/repository broker contracts on the standalone path: broker holds settle
through the same shared accounting authority with #811 catalog bounds, and
standalone Git grants can bind one exact normalized repository instead of
accepting extra path segments or unsafe repository strings.

## What changed

- `scripts/standalone-conversation-storage.ts`: expose the checked ledger
  `fence` and optional `expectedFence` on the scoped transaction wrapper. Existing
  callers without a fence keep the prior behavior.
- `scripts/standalone-ledger-owner.ts` and `scripts/standalone-workspace-ledger.ts`:
  typed `StandaloneLedgerTransactionRetiredError` for a `current` predicate that
  turns false before commit; the existing rollback path now surfaces a typed code.
- `scripts/standalone-settings-authority.ts`: reusable portable `SettingsHandle`
  over the shared `handleSettingsAccountingRequest` and
  `settingsReservationTransaction`. Every request requires the
  `x-aboiteau-ledger-fence` generation header and a live
  `x-aboiteau-settings-activation` token registered by
  `createSettingsActivation`. Missing tokens return 403
  `ledger_fence_required`/`settings_activation_required`; stale fences return 409
  `stale_generation`; unknown or retired activations return 409
  `activation_retired`. Transactions pass both the fence and the activation
  liveness predicate to `StandaloneWorkspaceLedger.transaction`, re-checking
  before the callback and before the synchronous commit/rollback point. All
  portable accounting routes (reserve, release, legacy and sourced usage, cutover
  read, exposure read) share this guard.
- `scripts/standalone-session-admission.ts`: creates one activation token per
  open session, stamps its current ledger generation and activation token onto
  every host Settings request, retires the token synchronously on close, and
  preserves string URL inputs and existing retired-activation checks.
- `scripts/standalone-install/host.ts`: fixture host Settings uses the shared
  fenced adapter instead of an inline unfenced handler.
- `src/settings-reservations.ts`: split the storage transaction source type so the
  shared `settingsReservationTransaction` adapter can be reused over a scoped
  standalone transaction without adding a parallel implementation.
- `src/git-egress.ts` and `scripts/portable-agent-host.ts`: optional
  `repository` binding on `GitProxyScope`, restricted to exact normalized
  `owner/repo` components with no `.`/`..` components and no `.git` suffix.
  Git smart-HTTP paths accept only two repository path segments (no optional
  extra `.git` segment), and bound grants compare the exact normalized target
  before credential lookup. The portable agent host accepts `gitRepository` and
  mints a repository-bound grant. Default unscoped grants remain compatible for
  legacy callers.
- `tests/standalone-settings-authority.test.ts`: portable tests for fence
  format/parse, missing/malformed/stale/retired refusals with unchanged accounting
  rows, reopen generation advance, stale reserve/release/usage/cutover/exposure
  refusal, catalog-priced broker hold and sourced settlement/release, duplicate
  replay without a second charge, bound contention (one grant, one 429), unknown
  hold retention under stale owner, Request input header layering, admission
  stamping, delayed-settings close leaving no hold, and activation retirement
  during a Settings transaction rolling back reserve, usage and release before
  commit.
- `tests/git-egress.test.ts` and `tests/portable-agent-host.test.ts`: repository-bound
  grants refuse another repository, extra repository path segments and malformed
  repository strings before credential lookup/upstream; the portable host wires
  the repository option end to end.

## Local checks (macOS arm64, Bun 1.4.4)

- `bun install --frozen-lockfile --ignore-scripts --offline` and
  `bun install --cwd runtime/opencode --frozen-lockfile --ignore-scripts --offline`:
  succeeded from cache.
- Focused Bun suite: `bun test tests/standalone-settings-authority.test.ts
  tests/standalone-conversation-storage.test.ts tests/standalone-joined-accounting.test.ts
  tests/qualification-ledger.test.ts tests/settings-reservations.test.ts
  tests/spend-catalog.test.ts tests/git-egress.test.ts tests/git-egress-push.test.ts
  tests/git-proxy-local.test.ts tests/portable-agent-host.test.ts
  tests/portable-provider-proxy.test.ts tests/portable-provider-host.test.ts
  tests/standalone-fetch.test.ts tests/standalone-install-fixture.test.ts
  tests/standalone-install-host.test.ts tests/standalone-wake-startup.test.ts`:
  80 passed, 0 failed, 1040 expect calls across 16 files (5 authority cases).
- Additional routing/egress checks: `tests/standalone-session-routes.test.ts`,
  `tests/git-egress-startup.test.ts` and `tests/standalone-fetch.test.ts`: 8 passed
  across 3 files.
- Focused Worker suite: `bun run test:workers test/provider-broker.test.ts
  test/repository-broker.test.ts test/repository-result-ledger.test.ts
  test/qualification-ledger.test.ts test/usage-ledger.test.ts
  test/budget-reservation-helper.test.ts`: 64 passed, 0 failed across 6 files.
- `bunx --no-install tsc --noEmit`, `tsc -p tsconfig.tests.json --noEmit` and
  `tsc -p tsconfig.worker-tests.json --noEmit`: passed.
- `bun run check:strict-types`: passed, 189 existing gold diagnostics, no new debt.
- Scoped ESLint on all changed/new TypeScript files with `--max-warnings 0`:
  0 warnings, 0 errors.
- `bun run check:lint-ratchet`: 1681 files, 868 existing identities, no new debt.
- `bun run check:dry`: 51/30 clones, 433/270 duplicated lines; unchanged.
- `bun run check:telemetry`: 8 required spans, 38 lifecycle event names present.
- `bun run check:file-size`: 4 existing files over 800 lines, no growth.
- `bun run check:config`, `bun run check:tenancy-boundaries` and
  `git diff --check`: passed.
- `bun test tests/work-register.test.ts`: 5 passed.

## Limits and open decisions

- This proves the portable checked-ledger path only. Worker `Settings` DO storage
  has no durable generation and remains unfenced; #456/#452/#459 hold authority
  transfer and hosted CI/Linux evidence is not claimed.
- Standalone admission still takes a host-supplied `SettingsHandle`; non-fixture
  `serve()` has no provisioned portable Settings authority yet. The fence and
  activation headers are trusted host-local hops, not public authentication,
  signed operator tokens, or a replacement for #460 identity.
- Activation retirement is checked before the transaction callback and again
  before the synchronous SQLite commit/rollback point. Once a commit point has
  completed while the activation was still live, a later close cannot undo that
  committed row; a late caller may still see the retired-owner refusal, and the
  current owner must reconcile the original operation ID. No asynchronous work or
  callback runs between the final current check and commit.
- The standalone provider proxy remains a single long-lived scoped capability for
  the runtime child; per-request broker admission, streaming marker scanning,
  credential custody (#461), decision/effect receipts (#801), and OS-level egress
  enforcement are not implemented here. Repository broker Worker authority/call
  state machine has not been moved to a host-neutral standalone adapter.
- Native execution samples/rates still do not post into the shared Settings usage
  authority; unknown native liability stays in the local native journal.
- Git repository binding is optional to preserve existing Worker/import callers;
  a host must supply `gitRepository` to get repository isolation. Bound grants
  require the exact normalized `owner/repo`; unbound legacy grants retain broad
  path compatibility.
- No paid or external provider call ran; synthetic destinations and local SQLite
  only.
