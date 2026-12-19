# #439 deadline policy and read-only preview — P0 slice

Date: 2026-12-19
Base: `8a841eb577e2efbe483137852bea9d6b2a9ab4eb` (origin/main, includes #835 delegation; rebased from 1c5770439b7ccf3ae9e2c1ddc411942100b8b36a)
Head: rebased slice commit on branch `delivery/439-deadlines-p0` (exact SHA reported in the parent handoff)
Scope: bounded policy entry points, trusted dispatch binding, legacy timeout
reconciliation and visible read-only preview. Rebased cleanly onto
`8a841eb577e2efbe483137852bea9d6b2a9ab4eb` (includes #835 delegation); no
conflicts occurred and TODO.md preserves both `WP-01-DELEGATION` and
`WP-01-DEADLINE-POLICY` with no #835 reverts. Synthetic tests only; no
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
  agent Settings record through `dispatchDeadlinePolicy`. The queued admission
  path passes the same validated settings policy to `markDispatched`;
  direct HTTP and Slack dispatch use the Conversation method; queued
  automation uses the same admission path. `bindTurnDeadlineClock` still
  commits inside the dispatch transaction and stores the frozen policy;
  malformed persisted policy fails before dispatch marking, and disabled or
  absent policy clears any prior clock. Post-dispatch settings changes do not
  alter the bound policy.
- **Visible read-only preview.** `projectStoredTurnObservation` loads the
  private clock through strict dispatch-identity validation and passes a
  read-only context to `projectTurnObservation`. `/state`, `/debug` and the
  Slack `!status` response show effective active/wall limits, elapsed and
  remaining time, paused time when present, current warn/steer/stop threshold
  or stop reason, and explicitly state the preview is not enforced. No private
  clock, policy threshold, wait-counter or reservation fields appear in public
  output; the exact legacy `observe_and_alert` shape is unchanged when no
  policy/clock is active.
- **Legacy timeout reconciliation.** The 30-minute observer close applies only
  when no valid bound deadline clock exists. A valid configured clock owns the
  dispatch's deadlines and the legacy close no longer pauses settlement or
  records a legacy timeout at 30 minutes. Missing, malformed or mismatched
  clocks keep the existing legacy behavior. Recovery's manual force-stop
  eligibility remains its separate 30-minute operator rule.
- **Cleanup.** The existing private key remains covered by scheduler reset and
  conversation reset/delete/discard cleanup; tests were preserved.

## Files changed

- `src/turn-deadline.ts`: strict admin/override parsers and exported config types.
- `src/turn-deadline-settings.ts`: settings patch validation and preservation.
- `src/settings.ts`: `turnDeadline` and `turnDeadlineAgent` fields and validation.
- `src/agent-preferences.ts`, `src/agent-preferences-route.ts`: bounded agent override read/update.
- `src/conversation/turn-deadline-clock.ts`: settings policy builder, state binding, read-only context loader, bound-clock predicate.
- `src/conversation/turn-deadline-observation.ts`: read-only stored observation projection.
- `src/conversation.ts`: trusted policy at direct dispatch and loaded status context.
- `src/conversation/admissions.ts`: queued dispatch policy wiring.
- `src/conversation/turn-observation.ts`: legacy 30-minute close skipped for a valid bound clock.
- `src/slack-commands.ts`: read-only `!status` deadline preview line.
- `tests/turn-deadline-settings.test.ts`, `tests/slack-commands.test.ts`:
  settings/validation, opt-out, override caps, unknown/spend rejection,
  status preview with pauses/remaining/stop reason and privacy.
- `test/turn-deadline-clock.test.ts`, `test/turn-deadline-policy.test.ts`:
  production settings validation route, agent preference bounds, direct and
  queued dispatch binding, frozen policy, malformed policy refusal, opt-out
  legacy shape, eviction/load status preview, private-field privacy, reset/
  delete cleanup and legacy timeout reconciliation.

## Checks run on this slice (local synthetic only)

- `bun test tests/turn-deadline-settings.test.ts tests/turn-deadline.test.ts tests/turn-observation.test.ts tests/settings.test.ts tests/slack-commands.test.ts tests/ui-agent-settings.test.ts tests/work-register.test.ts`
  — 108 passed, 0 failed (3,236 assertions).
- `bun run test:workers test/turn-deadline-policy.test.ts test/turn-deadline-clock.test.ts test/quota-admitting.test.ts test/message-delivery.test.ts test/budget-http-admission.test.ts test/budget-reservation-helper.test.ts test/conversation-slack-adapter.test.ts test/slack-commands.test.ts test/turn-retry.test.ts test/conversation-jobs.test.ts test/admission-attempt-reconciliation.test.ts test/turn-observe-timeout.test.ts test/workspace-revision.test.ts test/runtime-admission-telemetry.test.ts test/agent-settings.test.ts test/settings-admission-limits.test.ts test/internet-policy.test.ts test/tenancy-isolation-state.test.ts test/tenancy-isolation-operator.test.ts test/settings-restart.test.ts --maxWorkers=2`
  — 20 files, 212 tests passed.
- `bun run typecheck` (root, tests, worker-tests, UI, qualification configs and runtime/opencode) — passed, exit 0.
- `bun run check:strict-types` — 189 existing gold compiler diagnostics, no new debt.
- `bun run check:lint-ratchet` — 1714 files, 861 existing identities, no new debt.
- Scoped ESLint on changed source/tests — 0 errors; only pre-existing ratcheted warnings in legacy touched files.
- `bun run check:dry` — `{"40/clones":48,"40/duplicatedLines":406,"50/clones":30,"50/duplicatedLines":270}`.
- `bun run check:file-size` — 4 existing over-800 files, no growth.
- `bun run check:telemetry` — 8 required spans and 38 lifecycle event names present.
- `bun run check:config` — Wrangler configs agree.
- `bun run check:tenancy-boundaries` — 454 files, 0 violations.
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
