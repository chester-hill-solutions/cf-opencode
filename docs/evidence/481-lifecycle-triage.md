# #481/#487 Portable lifecycle triage (PORT-2)

Date: 2026-12-17. Scope: read-only review of the Worker lifecycle path and the
standalone session-job boundary, plus one local portable refusal-policy slice.
No authority was invented, no new Cloudflare/DO/D1/R2/Worker surface was added,
and no lifecycle kind was activated. The sovereignty and portability reference
path remains the standalone/Linux host; the Worker path is the current
implementation baseline.

## Summary

Standalone supports exactly 3 of 13 `ConversationJobKind` descriptors
(`turn:observe`, `admission:retry`, `recovery:wake`). The other 10 remain
refused. `scripts/standalone-session-jobs.ts` now carries one policy map for
all 13 kinds; unsupported scheduling fails with an explicit code and missing
host/producer, and structurally valid foreign/legacy wake rows are proven inert
rather than silently claimed or executed.

Two blockers dominate every remaining kind:

1. **Durability authority (#456 is still negative).** A Wake/state pair
   committed through the current standalone SQLite binding is not qualified to
   survive acknowledged reset/disk loss. #457/#458 own cross-process ownership,
   atomic state+wake claims and completion fences.
2. **Missing portable host/producer authority.** Checkpoint retry, Slack/reply
   delivery, workspace sync, automations, GitHub review and feedback verification
   need trusted local producers/hosts that do not exist in standalone today.
   None may be bootstrapped from a marker, token or inferred authority.

## Decision matrix (all 13 kinds)

| Kind | Worker path / effect | Standalone now | Portable requirement / blockers | Risk | Recommendation |
| --- | --- | --- | --- | --- | --- |
| `turn:observe` | `turnObserver.run`: observe/reconcile a dispatched turn, no prompt resend; exact message receipt fence. | Supported (`prepareObservation`, no-client observation). | Configured observation client, exact owner/receipt fence; #456 durability for acknowledged pairs. | Misattributed reply or duplicate settlement if owner changes; currently fenced. | **Implemented; keep exact.** |
| `admission:retry` | `processAdmissionRetry`: drain queued head under epoch/claim fence. | Supported (`startupWakes`, `retryAdmission`, reserved claim); one prompt, unknown hold visible. | Durable state+wake commit (#456); ownership/generation fences (#457/#458). | Duplicate dispatch after crash past external prompt; fenced by reservation + observation. | **Implemented; keep exact.** |
| `recovery:wake` | Worker stale-admission recovery and dispatched observation/reconciliation. | Supported as dispatched observation/reconciliation wake; queues are covered by `admission:retry`; Worker stale-admission branch is not ported. | Full stale-admission parity would need a fenced producer/phase reset (#458). | Narrow semantic divergence; documented, not silently expanded. | **Keep in supported 3; separate slice only if needed.** |
| `checkpoint:retry` | `processCheckpointRetry`: retry encrypted workspace/state archive to R2 after `checkpointPending` with bounded backoff. | Refused: `dependency-blocked` (no trusted retry producer/store). | Portable checkpoint store/key custody, trusted retry producer, #456 durability, #458 atomic claim/ack; #487 helper unregistered. | Duplicate/partial archives, key mismatch, retry loops, data loss. | **Later slice after #456/#458; never derive a token from a marker.** |
| `legacy:bootstrap` | Worker v1 alarm marker migration: rehydrate local jobs; sealed consumes marker once without work. | Refused: `host-only`; marker-only test proves no schedule/claim. | None portable: standalone has no legacy Worker alarm/migration marker. | Marker could be mistaken for authority/token. | **Explicit permanent refusal for standalone; keep Worker-only migration.** |
| `lease:renew` | `processLeaseRenew`: quota-aware container lease renew/adopt/release with idle-close scheduling. | Job refused; [pinned host renewal](../../scripts/standalone-lease-renewal.ts) only. | Existing scoped lease and quota authority required; supervisor and job integration open. | Unbounded renewal, quota bypass, pinned slot. | **Host/Worker-only until portable supervisor/lease host exists.** |
| `container:idle` | `idleClose.run`: quiescence proof, encrypted checkpoint, stop, lease release after idle deadline. | Refused: `host-only` (no managed container idle close). | Portable container lifecycle, quiescence proof, shutdown, checkpoint and lease integration. | High: data loss, leaked processes or leases. | **Host/Worker-only until supervisor/checkpoint/lease are ported.** |
| `check:notify` | `checkDispatcher.notify`: deliver workspace-check result notifications via Slack outbox. | Refused: `delivery-unported`. | Standalone workspace-check host, durable outbox/ack, Slack notify host; #458/#456. | Duplicate or missing notifications. | **Later slice (group B) after #458 with local recorder.** |
| `reply:deliver` | `finalReplies.deliver` + `automations.deliverPending`: Slack final-reply and automation delivery outbox. | Refused: `delivery-unported` (standalone HTTP has no Slack host). | Standalone Slack transport/outbox with persisted delivery receipts, idempotency, #458/#456. | Duplicate Slack messages or lost replies. | **Later slice (group B) after #458 and Slack host.** |
| `workspace:sync` | `workspaceSync.automatic`: keep-synced branch sync through bound repo, GitHub token and warm runtime control. | Refused: `delivery-unported`. | Bound repo/sync settings, GitHub credential host, controlled workspace/Stow sync, #458/#456. | Unauthorized push or conflicting remote head. | **Later slice (group B) after workspace/credential host; local recorder only.** |
| `automation:run` | `automations.automatic`: rule wake, scope/binding checks, queue admission, receipts and optional Slack delivery. | Refused: `delivery-unported`. | Rule store/scope, wake restoration, admission integration, delivery host, truthful terminal receipts (#160), #456/#458. | Duplicate scheduled runs, false completion, unauthorized effects. | **Later slice (group C) after #458/#160; admission alone is not completion.** |
| `github-review:run` | `githubReviews.wake`: GitHub review journal/runner, provider credential, accounting and review scope. | Refused: `provider-unported`. | Portable GitHub webhook/intake, credential custody, review accounting and journal fences, #456/#458. | Credential misuse, duplicate PR effects/charges. | **Host/Worker-only until portable GitHub provider/host exists.** |
| `harness-feedback:verify` | `verifyDeferredHarnessFeedback`: deferred GitHub approval lookup then enqueue trusted agent turn. | Refused: `provider-unported`. | Portable GitHub feedback intake/approval lookup, assistant tool host, configuration and admission, #456/#458. | Untrusted issue input reaching agent tools; duplicate turns. | **Host/Worker-only/later after portable GitHub intake and tool host.** |

## Implemented slice (PORT-2-TRIAGE)

- `scripts/standalone-session-jobs.ts`: single `sessionJobPolicies` table for
  all 13 kinds, deriving `sessionJobCapabilities`; refusal errors include the
  kind, refusal code and missing portable host/producer.
- `tests/standalone-session-jobs.test.ts`: verifies the exact supported set of
  three, explicit refusal for all ten unsupported kinds, and that structurally
  valid `sessionJob:<kind>` rows for unsupported kinds are inert (never returned
  by `pending`/`next`, never claimed or executed) while a supported wake still
  round-trips.
- No shared scheduler, Worker registry, lifecycle-handler registration,
  lifecycle marker/token producer or Cloudflare surface was changed.

## Next bounded slices

1. **Blocked foundation:** #456 durability authority and #457/#458 ownership,
   state+wake claims, completion fences and atomic marker/ack commit. Nothing
   in the ten refused kinds should be enabled before this.
2. **Group A:** `checkpoint:retry`, `lease:renew`, `container:idle` only after
   portable checkpoint store and supervisor/lease host definitions exist;
   `legacy:bootstrap` remains permanently refused on standalone. Acceptance:
   normal delivery, restart catch-up, duplicate delivery, changed owner,
   cancellation, invalid payload and crash before acknowledgement, with one
   authorized effect or visible unknown.
3. **Group B:** `check:notify`, `reply:deliver`, `workspace:sync` against local
   Slack/GitHub recorders; exact effect counts by operation ID before
   interruption, after restart/owner change and after lost-ack replay.
4. **Group C:** `automation:run`, `github-review:run`,
   `harness-feedback:verify`; requires #160 terminal-state truth, portable
   provider/credential hosts and bounded retry/no-starvation proofs.

## #487 · Disposable service prerequisite for `container:idle`

The installed [controller](../../scripts/standalone-install/host.ts) drains
maintenance, closes Fetch and releases its instance lock on shutdown. The
[managed importer](../../scripts/serve-workspace-import.ts) also owns a Git
proxy, database and persistent Stow child. Neither is an idle-close target.
[Worker idle close](../../src/conversation/idle-close.ts) additionally needs a
native generation, runtime quiescence, checkpoint and confirmed lease release.

[Opt-in local control](../../scripts/standalone-idle-service.ts) creates only a
fresh loopback health listener using the install listener and unconfigured
Fetch adapter. It accepts no process, endpoint or shutdown callback. An already
bound workspace and embedded empty idle session are required. The workspace
checkpoint guard checks pending effects; additional rows or unfamiliar state
fail closed. The listener has no native client, runtime data or session routes.

Arming starts a monotonic quiet interval. A request or another transaction on
the same ledger (even another scope or a rolled-back write) invalidates it.
The host invokes the returned check after the deadline. It repeats the bound
read and starts graceful listener stop without yielding after the final veto.
Only successful shutdown returns the service ID, generation and turn identity.
The proof and result are local to that instance, not durable receipts.
[Isolated probes](../../tests/standalone-idle-service.test.ts) exercise traffic,
queued writes during the final check, unresolved effects and cold reopen.
No scheduler, deployed host, process recovery or native stop is qualified.

## Local verification

All commands ran on the local macOS checkout at branch `delivery/481-lifecycle-triage`:

- Focused suite: `bun test tests/standalone-session-jobs.test.ts tests/lifecycle-handlers.test.ts tests/conversation-job-descriptors.test.ts tests/lease-renewal.test.ts tests/standalone-bootstrap-restart.test.ts tests/standalone-wake-startup.test.ts tests/recovery.test.ts tests/recovery-sealed.test.ts tests/recovery-dispatched.test.ts tests/lifecycle.test.ts tests/lifecycle-qualification.test.ts tests/control-lifecycle.test.ts tests/standalone-native-lifecycle.test.ts tests/standalone-session-routes.test.ts tests/work-register.test.ts` — 128 passed, 0 failed (15 files, 2344 expect calls).
- Scoped ESLint: `bunx eslint scripts/standalone-session-jobs.ts tests/standalone-session-jobs.test.ts` — clean.
- Test types: `bunx tsc -p tsconfig.tests.json --noEmit` — passed.
- `bun run check:lint-ratchet` — 1586 files, 868 existing identities, no new debt.
- `bun scripts/native-storage-qualification/build-probe.ts && bun scripts/provider-egress-qualification/build-probe.ts && bun run check:strict-types` — 189 existing gold compiler diagnostics, no new debt.
- `bun run check:dry` — passed (51 clones/433 lines at 40; 30 clones/270 lines at 50).
- `bun run check:telemetry` — passed (8 required spans, 38 lifecycle event names, no Sentry).
- `bun run check:file-size` — 4 existing files over 800 lines, no growth.
- `bun run check:config` — wrangler configs agree.
- `git diff --check` — clean.

## Limits

- Local evidence only: macOS Bun tests. No hosted CI, merge, deployment, gate
  transition, live provider call, paid work, Linux host qualification or
  production claim.
- Full `bun run typecheck`, full test suite and Linux host qualification were not
  run; only the focused/local checks above are claimed.
- #456 remains a hard hold; synthetic SQLite restart/reopen tests are not a
  durability authority.
- Standalone `recovery:wake` covers dispatched observation/reconciliation, not
  the Worker's separate stale-admission recovery branch.

### #487 · Standalone renewal prerequisite

Worker [maintenance](../../src/conversation/lease.ts) calls acquire-or-refresh
and may adopt a running container. The standalone host must never use that
path. Its optional binding uses the Settings activation and conversation
scope, an already bound workspace turn, and an independently supplied active
lease pin. The existing quota UPDATE checks tenant, agent, account and minute
limits and compares the original acquisition, renewal and expiry in the same
statement. No host route acquires, releases or migrates a lease.

The host commits an unknown receipt before calling Settings. A lost caller
reply replays the completed receipt. A lost Settings reply or retirement
during the call leaves the original operation unknown and blocks another
renewal pending reconciliation. The quota update and local acknowledgement
are separate commits. A cold host must independently establish the original
workspace binding; a receipt is historical evidence, not permission to run.

`bun test tests/standalone-lease-renewal.test.ts` uses a private on-disk
conversation ledger and synthetic in-memory SQLite quota rows. It exercises
the real renewal SQL, not a live Settings deployment. No supervisor, timer,
job acknowledgement, automatic reconciliation or authority transfer.
