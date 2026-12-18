# #802 Spend ceilings — Phase 1 slice

Date: 2026-12-18. Branch `delivery/802-spend-ceilings`. Base `316815bd3638852751893c8580ef8aa520f90dca`, rebased onto `7d514cf922d4fb72ed7e205edc2799abb1cb0964`.
Scope: bounded Phase 1 implementation for [#802](https://github.com/chester-hill-solutions/cf-opencode/issues/802); no deployment, live provider call, billing claim or roadmap gate change.

## What changed

- **Versioned spend catalog and worst-case bounds** (`src/spend-catalog.ts`):
  - Pure strict catalog parser, model/variant/effective-date resolution, worst-case bound math (prompt cached/cache-write/long-context, output/reasoning/image worst rates, fixed fee, markup, requested token caps), milli-dollar reservation rounding, catalog-priced usage, and strict hold-pricing metadata.
  - Unknown/malformed/ambiguous/expired entries fail closed; explicit free (`0`) is distinct from missing price.
  - Built-in catalog version `spend-catalog-2026-12-18.1` pins the provider-channel `openai/gpt-6-luna` card; its exact bound is `0.265572` and the rounded hold remains `0.266`.
- **Pinned hold metadata** (`src/settings-reservations.ts`, portable path too):
  - Optional `pricing` metadata carries `kind`, `guarantee`, `model`, `priceVersion`, `worstCaseUSD` and `basis`; legacy holds without it stay readable. Malformed metadata fails closed; same-ID replay requires matching amount and pricing; invalid input returns `400` code `invalid_reservation_input`; budget denial returns `429` code `budget_exceeded`.
- **Covered pre-call paths**:
  - Provider-channel model and repository-broker per-call holds reserve the catalog bound with pinned `priceVersion`; repository ledger accepts only matching channel evidence.
  - Objective response admission hold uses the objective catalog entry and checks pinned pricing when present.
  - GitHub review maps `GITHUB_REVIEW_PROVIDER` into a versioned entry, reserves the rounded worst-case bound (140,000 input / 4,096 output tokens), checks the input byte bound before dispatch, and treats provider usage above caps as unknown while retaining the hold.
  - Memory shadow filter requires `DECISION_PROVIDER_PRICE` and a Settings budget context; otherwise model calls are disabled (no-op). When enabled it reserves a bounded auxiliary hold, records catalog-priced usage only from validated input/output tokens, and retains the hold on unknown/ambiguous usage. Turn settlement is unchanged.
- **Exposure and labels**:
  - Portable `GET /usage/exposure` reports active worst-case holds, priced/legacy counts, pinned price versions and settled overshoot where a source recorded its reservation; `POST /usage` captures `reservedUSD` and `priceVersion` from the matching hold.
  - `GET /api/usage` adds `exposure` (actual, reserved, worst-case reserved, admitted, overshoot, unknown receipts, guarantee label, catalog version). `?include=pricing` adds read-only `priceCatalog`.
  - Work overview and Settings budget hint use honest admission-gate wording; runbook and README updated.
- **Tests**:
  - New `tests/spend-catalog.test.ts`: catalog validation/resolution, ambiguity/effective dates/variants, bound arithmetic, free vs unknown, overflow, usage pricing, hold metadata, label wording.
  - Extended `tests/settings-reservations.test.ts`: pricing pin/replay/conflict/invalid/legacy malformed, HTTP codes, exposure/overshoot.
  - Extended `tests/github-review-accounting.test.ts`, `test/memory-shadow.test.ts`, `test/budget-exposure.test.ts`, `test/github-review-automation.test.ts`.

## Guarantee boundaries (do not overclaim)

- Trusted OpenCode Work/Slack turns remain **daily admission gate** with the fixed $0.10 hold. This is **not** a whole-turn cap, not a broker pre-call gate for OpenCode, and not a provider-side spending cap.
- Broker-controlled/auxiliary paths above reserve worst-case catalog bounds before their calls and pin `priceVersion`; they still do not guarantee a provider invoice total, and they are not provider-attested caps.
- `dailyBudgetUSD = 0` keeps unlimited semantics. Unknown usage retains its hold and is never zeroed. Actual above hold is recorded in full and exposed as overshoot where source evidence exists; legacy/trusted-turn sources without matching reservation evidence are not retroactively assigned overshoot.
- `/api/usage` guarantee remains `admission-gate` with `providerSideCap: "not-attested"`.

## Deferred Phase 1 / remaining limits

- Trusted OpenCode per-call broker egress and whole-turn/retry/compaction caps (Phase 2).
- Provider-side cap attestation registry/UI and catalog refresh/operator override storage/API.
- D1 tenant USD ceiling 24 h TTL vs permanent Settings unknown-hold parity, mirroring on reserve/release/unknown, and cross-store orphan compensation.
- PGlite/standalone production authority extraction (PORT-3/#459) and multi-scope/team/principal budgets.
- Agent-name suggestions remain count-capped and excluded from workspace budget.
- Cursor/other auxiliary service costs remain outside model budgets.

## Verification (local only)

All checks are local on `delivery/802-spend-ceilings` from base `316815bd` after `bun install --frozen-lockfile --ignore-scripts` (root and `runtime/opencode`) and building the existing probes. No deployment, paid call or live billing proof.

- Focused Bun: `bun test tests/spend-catalog.test.ts tests/settings-reservations.test.ts tests/github-review-accounting.test.ts tests/request-pricing.test.ts tests/objective-response.test.ts tests/work-register.test.ts` — 35 passed (2129 assertions); plus `bun test tests/ui-workspace.test.ts tests/ui-agent-settings.test.ts tests/github-review-report.test.ts tests/settings.test.ts tests/budget.test.ts` — 85 passed; plus standalone/qualification ledger 9 passed.
- Focused Worker (vitest): memory-shadow, budget-exposure, github-review-automation, provider-channel, provider-broker (5 files, 51 passed); budget-reservations, budget-reservation-helper, budget-http-admission, budget-gate, repository-result-ledger, repository-broker, repository-admission (7 files, 84 passed); usage-sources, usage-ledger, usage-cutover, operator-reconciliation, objective-lifecycle, objective-pilot, turn-settlement (7 files, 51 passed); auth-foundation including request middleware pricing/exposure (69 passed). Total 255 Worker tests passed.
- TypeScript: `bunx tsc --noEmit` for tsconfig.json, tsconfig.tests.json, tsconfig.worker-tests.json and tsconfig.ui.json — all exit 0.
- `bun run check:strict-types` — passed (189 existing gold diagnostics, no new debt; required installing missing runtime dependencies and building existing probes, not baseline changes).
- Scoped ESLint on all changed source/tests/UI files — 0 warnings after refactoring new functions; `bun run check:lint-ratchet` — 1627 files, 868 existing identities, no new debt.
- `bun run check:dry` passed (51/30 clones, 433/270 duplicated lines); `check:telemetry` passed (8 spans, 38 event names); `check:file-size` passed (4 existing >800-line files, no growth); `check:config` passed; `git diff --check` clean.
- `bun test tests/work-register.test.ts` passed after adding the #802 register row.

## Not claimed

- No provider-side cap attestation or verification; no hard-cap claim for admission or broker holds.
- No live provider measurement of pricing, context/output caps, abort/timeout billing or invoice parity.
- No production/standalone authority or deployment change.
