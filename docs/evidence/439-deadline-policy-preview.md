# #439 deadline policy and read-only preview — P0 slice

Date: 2026-12-19
Base: `dcaaa97817a786e61875c0ae218b4f6df629b880` (origin/main, includes #835 delegation and #836 Railway container profile; rebased from 8a841eb577e2efbe483137852bea9d6b2a9ab4eb and 1c5770439b7ccf3ae9e2c1ddc411942100b8b36a)
Head: `6c3cfecf3ce50150395f72444a8513b16c033632` (rebased reviewed slice; original reviewed head 4edac6a55df9817387eda9c64ac74cd7ef379296); this fix commit follows it on `delivery/439-deadlines-p0`
Scope: bounded policy entry points, trusted dispatch binding, legacy timeout
reconciliation and visible read-only preview. Rebased cleanly onto
`dcaaa97817a786e61875c0ae218b4f6df629b880` (includes #835 and #836); no
conflicts occurred and TODO.md preserves `WP-01-DELEGATION`,
`PORT-8-RAILWAY-CONTAINER` and `WP-01-DEADLINE-POLICY` with no #835/#836
reverts. Synthetic tests only; no
deployment, hosted call, credential, spending, new Cloudflare binding, route,
dependency or gate/authority claim. #456/#455/#452 holds remain and the current
store remains authoritative.

## Implemented

- **Validated policy persistence.** `HarnessSettings` now carries optional
  operator `turnDeadline` authority/defaults and optional agent
  `turnDeadlineAgent` overrides. `src/turn-deadline-settings.ts` and strict
  parsers in `src/turn-deadline.ts` reuse `resolveTurnDeadline` defaults
  (20/30/40 minutes, wall defaults to the administrator cap), require explicit
  enablement and both caps, enforce ordering/caps, and reject unknown, spend,
  extension and control fields. Absent or `enabled: false` policy stays
  observation-only. The existing agent preferences route accepts an optional
  bounded `turnDeadlineAgent` update only while the operator policy is enabled;
  `null` clears it. No new public surface or UI was added.
- **Trusted dispatch binding.** `Conversation.markBudgetReservationDispatched`
  continues to accept only a dedicated fourth trusted argument (ordinary
  dispatch options cannot inject policy) and otherwise builds one from the
  agent Settings record through `settingsDispatchDeadline`. The production
  Conversation admissions adapter now forwards the full settings record
  including `turnDeadline` and `turnDeadlineAgent`; real Conversation wiring is
  covered for queued HTTP, direct HTTP, direct Slack and queued automation
  dispatch. A Settings read failure refuses direct marking and retries queued
  dispatch without marking; malformed persisted policy refuses before dispatch
  marking instead of downgrading to observation-only. `bindTurnDeadlineClock`
  commits inside the dispatch transaction and stores the frozen policy;
  explicit `enabled: false` clears a prior clock on re-dispatch, and
  post-dispatch settings changes do not alter the bound policy. Settings
  validation rejects caps or resolved deadlines beyond the usable clock range,
  and override validation requires complete enabled administrator limits so a
  corrupted stored admin record fails closed.
- **Visible read-only preview.** `projectStoredTurnObservation` loads the
  private clock through strict dispatch-identity validation and passes a
  read-only context to `projectTurnObservation`. `/state`, `/debug` and the
  Slack `!status` response show elapsed and remaining time, effective active
  and wall limits only while those limits are derivable, explicit deadline
  reached text after expiry, paused time only before expiry, current
  warn/steer/stop threshold or stop reason, and explicitly state the preview is
  not enforced. No private clock, policy threshold, wait-counter or reservation
  fields appear in public output; the exact legacy `observe_and_alert` shape
  is unchanged when no policy/clock is active. `docs/runbook.md` documents the
  bounded optional `turnDeadlineAgent` preference field, `null` clearing and
  operator `turnDeadline` settings.
- **Legacy timeout reconciliation.** The 30-minute observer close applies only
  when no valid bound deadline clock exists. A valid configured clock owns the
  dispatch's deadlines and the legacy close no longer pauses settlement or
  records a legacy timeout at 30 minutes. Malformed or mismatched clock records
  load as absent and keep the existing legacy behavior; unexpected clock
  storage failures propagate instead of falling back to legacy close. Recovery's
  manual force-stop eligibility remains its separate 30-minute operator rule.
- **Cleanup.** The existing private key remains covered by scheduler reset and
  conversation reset/delete/discard cleanup; tests were preserved.

## Files changed

- `src/turn-deadline.ts`: strict admin/override parsers and exported config types.
- `src/turn-deadline-settings.ts`: settings patch validation and preservation.
- `src/settings.ts`: `turnDeadline` and `turnDeadlineAgent` fields and validation.
- `src/agent-preferences.ts`, `src/agent-preferences-route.ts`: bounded agent override read/update.
- `src/conversation/turn-deadline-clock.ts`: settings policy builder, state binding, read-only context loader, bound-clock predicate.
- `src/conversation/turn-deadline-observation.ts`: read-only stored observation projection.
- `src/conversation.ts`: trusted policy at direct dispatch, full settings
  adapter for queued admission and loaded status context.
- `src/conversation/admissions.ts`: queued dispatch policy wiring without a
  fail-open settings catch.
- `src/conversation/turn-observation.ts`: legacy 30-minute close skipped for a
  valid bound clock; storage failures propagate.
- `src/slack-commands.ts`: read-only `!status` deadline preview line with
  derivable limits, reached wording and pre-expiry pauses only.
- `docs/runbook.md`: bounded `turnDeadlineAgent` preference field and operator
  `turnDeadline` settings contract.
- `tests/turn-deadline-settings.test.ts`: settings/validation, opt-out, override
  caps, usable clock range, unknown/spend rejection and required admin limits.
- `tests/slack-commands.test.ts`: status preview with effective limits,
  pauses/remaining time, stop reason, wall deadline reached and privacy.
- `test/turn-deadline-clock.test.ts`, `test/turn-deadline-policy.test.ts`:
  production settings validation route, agent preference null clearing and
  bounds, real Conversation direct HTTP, Slack, queued HTTP and queued
  automation dispatch binding, real settings read failure refusal, malformed
  policy refusal, explicit re-dispatch opt-out, frozen policy, eviction/load
  status preview, private-field privacy, reset/delete cleanup, malformed clock
  legacy fallback, storage failure propagation and legacy timeout reconciliation.

## Checks run on this slice (local synthetic only)

- `bun test tests/turn-deadline-settings.test.ts tests/turn-deadline.test.ts tests/turn-observation.test.ts tests/settings.test.ts tests/slack-commands.test.ts tests/ui-agent-settings.test.ts tests/work-register.test.ts`
  — 110 passed, 0 failed (3,266 assertions).
- `bun test tests/portable-workflows.test.ts tests/portable-conformance.test.ts`
  — 90 passed, 0 failed (569 assertions).
- `bun run test:workers test/turn-deadline-policy.test.ts test/turn-deadline-clock.test.ts test/quota-admitting.test.ts test/message-delivery.test.ts test/budget-http-admission.test.ts test/budget-reservation-helper.test.ts test/conversation-slack-adapter.test.ts test/slack-commands.test.ts test/turn-retry.test.ts test/conversation-jobs.test.ts test/admission-attempt-reconciliation.test.ts test/turn-observe-timeout.test.ts test/workspace-revision.test.ts test/runtime-admission-telemetry.test.ts test/agent-settings.test.ts test/settings-admission-limits.test.ts test/internet-policy.test.ts test/tenancy-isolation-state.test.ts test/tenancy-isolation-operator.test.ts test/settings-restart.test.ts --maxWorkers=2`
  — 20 files, 217 tests passed.
- `bun run typecheck` (root, tests, worker-tests, UI, qualification configs and runtime/opencode) — passed, exit 0.
- `bun run check:strict-types` — 189 existing gold compiler diagnostics, no new debt.
- `bun run check:lint-ratchet` — 1717 files, 861 existing identities, no new debt.
- Scoped ESLint on the 15 changed TS files — 0 errors, 24 pre-existing ratcheted warnings; no new identities.
- `bun bench/hybrid/workflows/check.ts --matrix` — exit 0 (matrix source review not required);
  `bun bench/hybrid/conformance/run.ts --qualify` — exit 1 as expected (qualification stays blocked).
- `bun run check:dry` — `{"40/clones":48,"40/duplicatedLines":406,"50/clones":30,"50/duplicatedLines":270}`.
- `bun run check:file-size` — 4 existing over-800 files, no growth.
- `bun run check:telemetry` — 8 required spans and 38 lifecycle event names present.
- `bun run check:config` — Wrangler configs agree.
- `bun run check:tenancy-boundaries` — 454 files, 0 violations.
- `bun test tests/work-register.test.ts` — 5 passed, 0 failed (2,179 assertions).
- `git diff --check` — clean.
- Not run: full Bun/Worker suites, hosted Work/Chat or Slack journeys, deployment, Objective/delegated or standalone parity runs.

## Limits, holds and next slice

- **Wait continuity remains blocked.** `advanceTurnDeadlineClock` still has no
  production caller and no polling or inferred waits were added. The clock's
  wait fields are exercised only by synthetic fixtures; real pauses will remain
  zero until an authoritative replayable question/approval transition source
  with continuity evidence is integrated. Preview supports pause display when
  valid wait evidence exists.
- **No enforcement actions or extensions.** Policy preview is read-only
  (`enforced: false`); there is no automatic warn/steer/stop executor,
  configurable steering message, idempotent action receipt, termination
  verification, hold settlement change or extension request/grant schema. The
  observer does not close at the configured stop deadline, so a bound policy
  currently reports stop due instead of acting on it.
- **Delegated/standalone parity.** The Objective `objective-turn` delegated
  path bypasses `markBudgetReservationDispatched` and remains without a bound
  deadline clock; standalone session jobs and independent Work UI display are
  also unchanged beyond the shared `/state` preview and Slack `!status` line.
- **Next.** Land an authoritative durable wait-transition source with replay
  cursor/proof, then add per-action durable receipts around existing delivery
  controls with predecessor-only steering/stop, verified termination, hold
  retention until settlement, configurable text and extension approval limits;
  reconcile manual recovery timeout eligibility and delegated/standalone parity
  separately. Do not enable actions or claim enforcement before that proof.
