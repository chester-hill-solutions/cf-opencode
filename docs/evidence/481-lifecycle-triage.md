# #481/#487 Portable lifecycle triage (PORT-2)

Updated 2026-12-20. Local portable lifecycle evidence; no production activation.

## Summary

The default standalone host supports three of thirteen descriptors:
`turn:observe`, `admission:retry` and `recovery:wake`. Two more have separate
trusted bindings for narrow operations: a workspace checkpoint retry and one
existing-lease renewal. Neither is enabled by a wake or an unrelated binding.
The remaining eight are refused. The Worker still owns the broader lifecycle.

Two blockers dominate every remaining kind:

1. **Durability authority (#456 is still negative).** A Wake/state pair
   committed through the current standalone SQLite binding is not qualified to
   survive acknowledged reset/disk loss. #457/#458 own cross-process ownership,
   atomic state+wake claims and completion fences.
2. **Missing portable host/producer authority.** Slack/reply
   delivery, workspace sync, automations, GitHub review and feedback verification
   need trusted local producers/hosts that do not exist in standalone today.
   None may be bootstrapped from a marker, token or inferred authority.

## Decision matrix (all 13 kinds)

| Kind | Worker path / effect | Standalone now | Portable requirement / blockers | Risk | Recommendation |
| --- | --- | --- | --- | --- | --- |
| `turn:observe` | `turnObserver.run`: observe/reconcile a dispatched turn, no prompt resend; exact message receipt fence. | Supported (`prepareObservation`, no-client observation). | Configured observation client, exact owner/receipt fence; #456 durability for acknowledged pairs. | Misattributed reply or duplicate settlement if owner changes; currently fenced. | **Implemented; keep exact.** |
| `admission:retry` | `processAdmissionRetry`: drain queued head under epoch/claim fence. | Supported (`startupWakes`, `retryAdmission`, reserved claim); one prompt, unknown hold visible. | Durable state+wake commit (#456); ownership/generation fences (#457/#458). | Duplicate dispatch after crash past external prompt; fenced by reservation + observation. | **Implemented; keep exact.** |
| `recovery:wake` | Worker stale-admission recovery and dispatched observation/reconciliation. | Supported as dispatched observation/reconciliation wake; queues are covered by `admission:retry`; Worker stale-admission branch is not ported. | Full stale-admission parity would need a fenced producer/phase reset (#458). | Narrow semantic divergence; documented, not silently expanded. | **Keep in supported 3; separate slice only if needed.** |
| `checkpoint:retry` | Worker split archive and bounded retry. | [Opt-in workspace checkpoint](port-452-qualification.md); default refused. | Pinned source, private archive and host-held key. | Partial upload or lost reply. | Verify immutable readback before receipt publication. |
| `legacy:bootstrap` | Worker v1 alarm marker migration: rehydrate local jobs; sealed consumes marker once without work. | Refused: `host-only`; marker-only test proves no schedule/claim. | None portable: standalone has no legacy Worker alarm/migration marker. | Marker could be mistaken for authority/token. | **Explicit permanent refusal for standalone; keep Worker-only migration.** |
| `lease:renew` | `processLeaseRenew`: quota-aware container lease renew/adopt/release with idle-close scheduling. | Opt-in [pinned host renewal](../../scripts/standalone-lease-renewal.ts); default refused. | Existing scoped lease and quota authority required; supervisor integration open. | Unbounded renewal, quota bypass, pinned slot. | One authorized renewal; no adoption or release. |
| `container:idle` | `idleClose.run`: quiescence proof, encrypted checkpoint, stop, lease release after idle deadline. | Refused: `host-only` (no managed container idle close). | Portable container lifecycle, quiescence proof, shutdown, checkpoint and lease integration. | High: data loss, leaked processes or leases. | **Host/Worker-only until supervisor/checkpoint/lease are ported.** |
| `check:notify` | `checkDispatcher.notify`: deliver workspace-check result notifications via Slack outbox. | Refused: `delivery-unported`. | Standalone workspace-check host, durable outbox/ack, Slack notify host; #458/#456. | Duplicate or missing notifications. | **Later slice (group B) after #458 with local recorder.** |
| `reply:deliver` | `finalReplies.deliver` + `automations.deliverPending`: Slack final-reply and automation delivery outbox. | Refused: `delivery-unported` (standalone HTTP has no Slack host). | Standalone Slack transport/outbox with persisted delivery receipts, idempotency, #458/#456. | Duplicate Slack messages or lost replies. | **Later slice (group B) after #458 and Slack host.** |
| `workspace:sync` | `workspaceSync.automatic`: keep-synced branch sync through bound repo, GitHub token and warm runtime control. | Refused: `delivery-unported`. | Bound repo/sync settings, GitHub credential host, controlled workspace/Stow sync, #458/#456. | Unauthorized push or conflicting remote head. | **Later slice (group B) after workspace/credential host; local recorder only.** |
| `automation:run` | `automations.automatic`: rule wake, scope/binding checks, queue admission, receipts and optional Slack delivery. | Refused: `delivery-unported`. | Rule store/scope, wake restoration, admission integration, delivery host, truthful terminal receipts (#160), #456/#458. | Duplicate scheduled runs, false completion, unauthorized effects. | **Later slice (group C) after #458/#160; admission alone is not completion.** |
| `github-review:run` | `githubReviews.wake`: GitHub review journal/runner, provider credential, accounting and review scope. | Refused: `provider-unported`. | Portable GitHub webhook/intake, credential custody, review accounting and journal fences, #456/#458. | Credential misuse, duplicate PR effects/charges. | **Host/Worker-only until portable GitHub provider/host exists.** |
| `harness-feedback:verify` | `verifyDeferredHarnessFeedback`: deferred GitHub approval lookup then enqueue trusted agent turn. | Refused: `provider-unported`. | Portable GitHub feedback intake/approval lookup, assistant tool host, configuration and admission, #456/#458. | Untrusted issue input reaching agent tools; duplicate turns. | **Host/Worker-only/later after portable GitHub intake and tool host.** |

## Original default-policy slice (PORT-2-TRIAGE, 2026-12-17)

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
   state+wake claims, completion fences and atomic marker/ack commit. Local opt-in tests
   cannot authorize deployment or authority transfer.
2. **Group A:** Full checkpoint recovery, recurring lease supervision and
   `container:idle` still require portable runtime authority;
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

## #487 · Scheduled native idle observation

A health listener is not the runtime generation named by `container:idle`.
The Worker [close path](../../src/conversation/idle-close.ts) requires a
native supervisor, stream and usage coordination, verified checkpoint,
durable closing intent, confirmed stop and capacity release. Standalone has
no such supervisor. The descriptor stays refused, even on a probe-enabled host.

[Admission control](../../scripts/standalone-idle-probe.ts) schedules one
read-only observation using the shared wake timer. Its trusted binding supplies
the existing warm client, its actual runtime use gate, authenticated generation
reader and original conversation and turn. No runtime is started. The host
serializes admission and usage, requires a quiet workspace and empty usage
inventory, and runs the [native proof](../../src/runtime-quiescence.ts)
under exclusive access. Demand, retirement, scope changes or a different
usage snapshot veto the result. The caller sees only an observation digest
or `unverified`; neither authorizes closure.

The timer belongs to one activation. There is no durable close job, startup
replay or acknowledgement. Reopening requires a fresh binding and schedule.
[Tests](../../tests/standalone-idle-probe.test.ts) use real admission,
SQLite and a loopback sibling with synthetic Settings and native reads.
They do not prove a live runtime idle, replay financial logs or qualify
checkpoint, shutdown, lease release or crash recovery.

## #466/#487 · Owned disposable workload supervisor

[Supervisor](../../scripts/standalone-disposable-supervisor.ts) is a host
control for one empty, already-bound scope and a creator-held private channel.
It cannot start or adopt a workload. Inventory alone is never authority. The
host must supply its current-ownership and synchronous quiescence checks and
the same runtime gate used by all work. A prior observation digest is not
accepted. The target is the execution UUID, generation, manifest digest, full
container ID and start timestamp. No caller chooses a PID or shutdown command.

An exclusive attempt commits `unknown` before the effect. Rootless discovery
must find exactly one running incarnation. Retirement, new demand, ledger
activity or lost quiescence veto the request. The host issues one cooperative
request without yielding after the final check. A matching reply, child exit
and independent clean exit readback are all required. Timeout, conflicting
inventory and lost reply remain unknown; reopening cannot resend or transfer
the original authority. The stop receipt is a terminal row in this dedicated
scope. There is no automatic reconciliation.

[Linux qualification](../../tests/fixtures/podman-supervisor.ts) reuses the
offline rootless limits probe with a private stdin channel, no network, the
same cgroup limits and eight-second lifetime. It checks the sibling listener
and removes only its own fixture. [Isolated faults](../../tests/standalone-disposable-supervisor.test.ts)
cover ambiguity, owner rotation, activity and lost acknowledgements.
A cooperative, childless probe does not qualify arbitrary descendants, native
OpenCode shutdown, checkpoint publication, capacity release or `container:idle`.

## #487 · Disposal fences preparation

[Worker idle close](../../src/conversation/idle-close.ts) excludes new
preparation while closing. The [disposable supervisor](../../scripts/standalone-disposable-supervisor.ts)
already excluded a second request, but that alone did not prevent an
admission host reopening the same session after a lost reply.

Conversation storage opens the ledger in [exclusive mode](../../scripts/standalone-ledger-owner.ts).
A competing process cannot open the supervisor handle while admission owns
the directory. The in-memory claim coordinates handles within that lease.

The [scope fence](../../scripts/standalone-disposable-fence.ts) uses the
existing stop row without a new migration. An activation first claims its
conversation on the shared ledger generation and reads the row before Settings
activation or wake startup. A live host blocks disposal, even between messages.
If disposal committed first, any stop row, including an unknown, malformed or
confirmed receipt, prevents admission. The durable check survives a cold
reopen. The same veto protects direct workspace publication and lease renewal.
There is no reset, resumption or automatic second close for this scope.

**No `container:idle` registration.** #994 can confirm a cooperative
child's exit only. #987 verifies an encrypted workspace snapshot, not the
native session archive. Neither proves native stream drain, usage-log replay,
runtime generation and descendant quiescence, verified split publication or
conditional capacity release. Scheduling a stop on a timer would bypass those
obligations. [Tests](../../tests/standalone-disposable-supervisor.test.ts)
exercise both claim orders, cold reopen, pending obligations and sibling
isolation with synthetic control channels and private SQLite.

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
the real renewal SQL, not a live Settings deployment. No supervisor, automatic reconciliation or authority transfer.

### #487 · One scheduled lease renewal

The trusted admission host opts in with `leaseRenewal` for one conversation
and original request. Its control schedules a deadline before expiry, cancels
a matching unclaimed wake, or returns status. Scheduling checks the actual
active quota row. Delivery checks the session, epoch, token, original lease
and already-bound workspace. Restart requires an independently established
workspace binding. No wake may bind, acquire, adopt, release or recur.

[Standalone host tests](../../tests/standalone-lease-wake.test.ts) exercise
the timer, indexed cold startup, cancellation, duplicate delivery, malformed
and stale wakes, quota changes, expiry and lost SQL replies. Claim commits
wake removal together with the unknown receipt before Settings I/O. A
completed receipt replays; ambiguity stays blocked without a second update.
The host restores missing eligible queue and running observation wakes before
renewal. It does not restart exhausted pre-acknowledgement observation.

[Worker tests](../../test/runtime-lease.test.ts) and
[quota stop](../../test/quota-lease-stop.test.ts) cover the wider lifecycle:
acquire-or-refresh, recurring maintenance, adoption and confirmed release.
These are not standalone capabilities. Local synthetic SQLite and controlled
time are not unattended production qualification.
