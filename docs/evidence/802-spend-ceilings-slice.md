# #802 Spend ceilings — Phase 1 slice

Date: 2026-12-18. Branch `delivery/802-spend-ceilings`. Base `316815bd3638852751893c8580ef8aa520f90dca`, rebased onto `7d514cf922d4fb72ed7e205edc2799abb1cb0964`; review fixes committed after `bdc97f8`.
Scope: bounded Phase 1 implementation for [#802](https://github.com/chester-hill-solutions/cf-opencode/issues/802); no deployment, live provider call, billing claim or roadmap gate change.

## What changed

- **Versioned spend catalog and worst-case bounds** (`src/spend-catalog.ts`):
  - Pure strict catalog parser with allowed-key sets at every object level (unknown keys, typos and malformed shapes fail closed), model/variant/effective-date resolution, worst-case bound math, catalog usage pricing, and strict hold-pricing metadata.
  - Long-context input/output and markup multipliers must be >= 1 (parser rejects below 1; bound/usage computations also floor at 1 as defense in depth).
  - Effective dates accept only validated ISO dates or calendar-valid datetimes with explicit `Z`/offset; rolled-over dates, timezone-less timestamps and non-finite resolution instants fail closed.
  - Worst-case bounds cover prompt cached/cache-write and long-context rates, output/reasoning/image worst rates, fixed fee, markup and requested token caps. Tiny positive bounds round up to the minimum $0.001 hold; negative/NaN/overflow bounds return `NaN`. Catalog usage costing rejects input above context, output above max output, invalid cache counts and non-finite totals; explicit free (`0`) is distinct from missing price.
  - Hold metadata requires a valid basis/guarantee pairing (catalog basis with admission-ceiling or broker-pre-call; legacy fixed-hold basis with admission-gate only; provider-attested is not accepted as a local hold), and `holdPricingCoversCost` enforces cost coverage.
  - Built-in catalog version `spend-catalog-2026-12-18.1` pins the provider-channel `openai/gpt-6-luna` card; its exact bound is `0.265572` and the rounded hold remains `0.266`.
- **Pinned hold metadata and invariants** (`src/settings-reservations.ts`, portable path too):
  - Optional `pricing` metadata carries `kind`, `guarantee`, `model`, `priceVersion`, `worstCaseUSD` and `basis`; legacy holds without it stay readable. Malformed metadata fails closed; stored holds must satisfy the cost invariant; new catalog holds must cover `reservationUSDForBound(worstCaseUSD)`.
  - Same-ID replay requires matching amount and pricing. A legacy hold replayed after upgrade can adopt pinned metadata when its cost covers the rounded bound; a pre-upgrade unrounded GitHub review hold that covers the exact bound stays explicitly legacy and still grants/releases instead of wedging on metadata conflict. Under-covering replays fail closed.
  - Invalid input returns `400` code `invalid_reservation_input` (or `invalid_pricing` for inconsistent/invalid pricing); budget denial returns `429` code `budget_exceeded`.
- **Covered pre-call paths**:
  - Provider-channel model and repository-broker per-call holds reserve the catalog bound with pinned `priceVersion`; repository ledger accepts only exact matching channel evidence (price version, model, kind, guarantee, basis, exact bound and rounded coverage).
  - Objective response admission hold uses the objective catalog entry; confirmation requires exact pinned pricing including basis, price version and worst-case amount.
  - GitHub review maps `GITHUB_REVIEW_PROVIDER` into a versioned entry, reserves the rounded worst-case bound (140,000 input / 4,096 output tokens), checks the input byte bound before dispatch, and treats provider usage above caps as unknown while retaining the hold.
  - Memory shadow filter requires `DECISION_PROVIDER_PRICE` and a Settings budget context; otherwise model calls are disabled (no-op). When enabled it reserves a bounded auxiliary hold, records catalog-priced usage only from validated input/output tokens, and retains the hold on unknown/ambiguous usage. Turn settlement is unchanged.
- **Exposure, labels and UI**:
  - Portable `GET /usage/exposure` reports active worst-case holds (including legacy `usage:<date>:reserve:*` rows in totals and legacy count), priced/legacy counts, pinned price versions and settled overshoot where a source recorded its reservation; `POST /usage` captures `reservedUSD` and `priceVersion` from the matching hold.
  - `overshootUSD` is `0` when settled sources recorded hold evidence without overshoot and `null` when no settled source recorded a hold or the exposure view is unavailable; `overshootCount` reports overshooting sources.
  - `GET /api/usage` adds `exposure` (actual, reserved, worst-case reserved, admitted, overshoot, unknown receipts, guarantee label, catalog version). `?include=pricing` adds read-only `priceCatalog`. Pure `provider-channel/modes` and `web/workspace/usage-view` helpers keep read-only pricing/UI testable without Worker-only imports.
  - Work overview and Settings budget hint use honest admission-gate wording, distinguish unavailable/legacy/no-evidence/zero overshoot, and show catalog version; runbook and README updated.
- **Tests**:
  - New `tests/spend-catalog.test.ts`: strict key/multiplier/date validation, resolution/ambiguity/effective dates/variants/non-finite instants, bound arithmetic and tiny rounding, free vs unknown, usage caps, hold metadata/coverage and label wording.
  - New `tests/request-pricing.test.ts` coverage: live exposure, 503/unparseable/invalid exposure fallback, totals/budget validation, unlimited budget 0, `include=pricing` catalog.
  - Extended `tests/settings-reservations.test.ts`: pricing pin/replay/conflict/underfunded/invalid/legacy malformed, legacy adoption and unrounded GitHub-review hold replay, legacy reserve rows, overshoot null/zero semantics, HTTP codes and exposure.
  - Extended `tests/ui-workspace.test.ts`: live/unavailable/legacy exposure parser and rendered UsageSection wording for worst-case reserved, unknown count, catalog, overshoot zero vs not measured.
  - Extended `test/budget-exposure.test.ts` (Worker `/api/usage?include=pricing` exposure/guarantee/overshoot/catalog assertions, objective pricing negative controls, legacy GitHub-review replay), `test/repository-result-ledger.test.ts` (mismatched/malformed/inconsistent active hold pricing), `test/provider-channel.test.ts` (reserve request pins pricing/priceVersion), `test/helpers/request-middleware.ts`, `test/github-review-automation.test.ts`, `test/memory-shadow.test.ts` and `tests/github-review-accounting.test.ts`.

## Guarantee boundaries (do not overclaim)

- Trusted OpenCode Work/Slack turns remain **daily admission gate** with the fixed $0.10 hold. This is **not** a whole-turn cap, not a broker pre-call gate for OpenCode, and not a provider-side spending cap.
- Broker-controlled/auxiliary paths above reserve worst-case catalog bounds before their calls and pin `priceVersion`; they still do not guarantee a provider invoice total, and they are not provider-attested caps.
- `dailyBudgetUSD = 0` keeps unlimited semantics. Unknown usage retains its hold and is never zeroed. Actual above hold is recorded in full and exposed as overshoot where source evidence exists; legacy/trusted-turn sources without matching reservation evidence are not retroactively assigned overshoot (`null`, not `0`).
- `/api/usage` guarantee remains `admission-gate` with `providerSideCap: "not-attested"`.

## Deferred Phase 1 / remaining limits

- Trusted OpenCode per-call broker egress and whole-turn/retry/compaction caps (Phase 2).
- Provider-side cap attestation registry/UI and catalog refresh/operator override storage/API. Built-in channel pricing is code-pinned; GitHub review and memory-shadow pricing come from their operator JSON configuration and require exact keys/multipliers >= 1.
- D1 tenant USD ceiling 24 h TTL vs permanent Settings unknown-hold parity, mirroring on reserve/release/unknown, and cross-store orphan compensation.
- PGlite/standalone production authority extraction (PORT-3/#459) and multi-scope/team/principal budgets.
- Agent-name suggestions remain count-capped and excluded from workspace budget.
- Cursor/other auxiliary service costs remain outside model budgets.
- Legacy pre-upgrade GitHub review holds with an unrounded exact cost stay explicitly legacy (no pinned metadata is persisted); new holds use the rounded bound and pinned metadata.

## Verification (local only)

All checks are local on `delivery/802-spend-ceilings` from base `316815bd` / rebased `7d514cf` after `bun install --frozen-lockfile --ignore-scripts` (root and `runtime/opencode`) and building the existing probes. No deployment, paid call or live billing proof.

- Focused Bun: `bun test tests/spend-catalog.test.ts tests/request-pricing.test.ts tests/settings-reservations.test.ts tests/objective-response.test.ts tests/ui-workspace.test.ts tests/github-review-accounting.test.ts tests/ui-agent-settings.test.ts tests/github-review-report.test.ts tests/settings.test.ts tests/budget.test.ts tests/work-register.test.ts` — 131 passed (2937 expect calls) across 11 files.
- Standalone/qualification ledger: `bun test tests/standalone-joined-accounting.test.ts` — 6 passed (42 expect calls); `bun test tests/qualification-ledger.test.ts` — 3 passed (21 expect calls).
- Focused Worker (`bunx vitest run`): 20 files, 259 passed: memory-shadow, budget-exposure, github-review-automation, provider-channel, provider-broker, budget-reservations, budget-reservation-helper, budget-http-admission, budget-gate, repository-result-ledger, repository-broker, repository-admission, usage-sources, usage-ledger, usage-cutover, operator-reconciliation, objective-lifecycle, objective-pilot, turn-settlement, auth-foundation.
- TypeScript: `bunx tsc --noEmit` for tsconfig.json, tsconfig.tests.json, tsconfig.worker-tests.json and tsconfig.ui.json — all exit 0.
- `bun run check:strict-types` — passed (189 existing gold diagnostics, no new debt).
- Scoped ESLint over all branch-changed/added TS/TSX files — 0 errors; 18 pre-existing warnings in changed `src/conversation.ts`, no new warnings in changed/new files. `bun run check:lint-ratchet` — 1645 files, 868 existing identities, no new debt.
- `bun run check:dry` passed (51/30 clones, 433/270 duplicated lines); `check:telemetry` passed (8 spans, 38 event names); `check:file-size` passed (4 existing >800-line files, no growth); `check:config` passed; `git diff --check` clean.
- `bun test tests/work-register.test.ts` — 5 passed (1966 expect calls) after updating the #802 register row.

## Not claimed

- No provider-side cap attestation or verification; no hard-cap claim for admission or broker holds.
- No live provider measurement of pricing, context/output caps, abort/timeout billing or invoice parity.
- No production/standalone authority or deployment change.
