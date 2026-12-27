# Workspace sync, turn control and accounting

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](lifecycle.md) · [Next](workspace.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 1735–2248.
Results and references to “current” apply to the revisions described below.

- [workspace lifecycle decisions](#wave-added-on-2026-12-24-workspace-lifecycle-decisions)
- [workspace sync decisions](#wave-added-on-2026-12-24-workspace-sync-decisions)
- [turn reply plans and passive routes](#wave-added-on-2026-12-24-turn-reply-plans-and-passive-routes)
- [same-turn retry decisions](#wave-added-on-2026-12-24-same-turn-retry-decisions)
- [conversation turn observation decisions](#wave-added-on-2026-12-24-conversation-turn-observation-decisions)
- [conversation budget reservation decisions](#wave-added-on-2026-12-24-conversation-budget-reservation-decisions)
- [conversation accounting cutover decisions](#wave-added-on-2026-12-24-conversation-accounting-cutover-decisions)
- [Conversation runtime-upgrade differential and timings](#conversation-runtime-upgrade-differential-and-timings)
- [conversation delivery-control decisions](#wave-added-on-2026-12-24-conversation-delivery-control-decisions)
- [conversation lease intent decisions](#wave-added-on-2026-12-24-conversation-lease-intent-decisions)
- [conversation admission decisions](#wave-added-on-2026-12-24-conversation-admission-decisions)

## Migration notes

### Wave added on 2026-12-24 (workspace lifecycle decisions)

Warmed same-process comparison against the original TypeScript archived from
`git show HEAD:src/conversation/workspace-lifecycle.ts` (with the original
workspace-profile wrapper and an in-memory Durable Object storage mock), using
a deterministic clock and UUID sequence and the same mocked `cleanupOwned`
seams. Ten differential scenarios matched exactly, including response bodies
and header order, storage contents, storage/txn read/write call sequences and
cleanup invocation order: defaults/routes/method/query/bad-JSON,
profile update validation and unchanged-before-revision ordering, discard
refusal/success/history/conflicts, discard body validation, cleanup failure and
resume, pending-alias creation/completion/historical retries, malformed
pending/record/alias storage, legacy cleanup blocked/intent/mismatch/corruption/
thrown failures, lost completion acknowledgement, and stored-profile
corruption/error envelopes.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| GET `/workspace/profile` | 6.425 us | 9.832 us | 1.53x |
| PUT `/workspace/profile` invalid retention | 3.510 us | 9.619 us | 2.74x |
| PUT `/workspace/profile` unchanged decision | 6.573 us | 17.752 us | 2.70x |
| POST `/workspace/discard` invalid request | 3.389 us | 8.736 us | 2.58x |
| GET `/workspace/discard?requestID=bad` | 1.949 us | 5.561 us | 2.85x |
| `hasPending` (valid pending record) | 5.128 us | 10.489 us | 2.05x |
| GET `/workspace/profile` with pending (discarding) | 9.191 us | 19.483 us | 2.12x |
| POST `/workspace/discard` historical alias retry | 23.096 us | 41.092 us | 1.78x |

Direct warmed wasm timings (20,000 iterations): `workspaceLifecycleParseUpdate`
1.561 us valid / 1.251 us invalid; `workspaceLifecycleUpdateDecision` 2.274 us
unchanged / 1.834 us conflict; `workspaceLifecycleRoute` 0.686 us match /
0.748 us method-not-allowed; `workspaceLifecycleParseDiscard` 1.498 us;
`workspaceLifecycleParseLegacy` 1.624 us; `workspaceLifecycleDiscardPrevious`
2.207 us; `workspaceLifecycleDiscardCompletion` 2.749 us;
`workspaceLifecyclePendingFence` 0.912 us; `workspaceLifecycleFetchError`
0.797 us.

Profile/request validation, legacy parsing, pending/alias/completion conflict
ordering, route/status decisions and error envelopes now run in Blood. Storage
reads/writes/transactions, clocks, random UUIDs, initial profile WebCrypto
digest, `cleanupOwned` orchestration and `Response` construction stay in
TypeScript. The full mocked request path crosses the boundary several times,
which is the measured 1.5–2.9x overhead for work that completes in under 42 us.

### Wave added on 2026-12-24 (workspace sync decisions)

Warmed same-process comparison against the original TypeScript archived from
`git archive HEAD` with identical mocked storage, state, lock, busy/warm, head,
control, token and schedule/cancel seams, a fixed clock and mocked GitHub
fetches. A 37-scenario differential run (unbound/malformed GET and default
status, binding mismatch and corrupt stored mode, keep-synced warm/cold, manual
from keep-synced, malformed/null/array mode bodies, unbound PUT, busy/cold
manual, current/synced/no-branch/head-null/control-failure/weird-outcome/
thrown-fetch syncs, DELETE 405, automatic binding/cold/manual/busy/current,
arm/clear, invalid receipt, pinned binding control body and token-absent
public/private paths) matched exactly, including response status/headers/body,
storage contents and key order, host-call order and exact control request
bodies.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| GET `/workspace/sync` (bound manual) | 6.889 us | 10.571 us | 1.53x |
| GET `/workspace/sync` (unbound default) | 0.596 us | 2.717 us | 4.56x |
| PUT `/workspace/sync` keep-synced (warm) | 8.659 us | 17.296 us | 2.00x |
| POST `/workspace/sync` manual (synced) | 14.295 us | 27.383 us | 1.92x |
| POST `/workspace/sync` manual (current) | 14.056 us | 25.951 us | 1.85x |
| `automatic()` keep-synced current | 12.232 us | 24.912 us | 2.04x |
| `arm()` keep-synced | 6.243 us | 10.509 us | 1.68x |

Direct warmed wasm timings (20,000 iterations): `workspaceSyncRoute` 1.286 us;
`workspaceSyncStatus` 2.588 us; `workspaceSyncParseMode` 0.936 us valid /
0.903 us invalid; `workspaceSyncRecordUpdate` 2.539 us;
`workspaceSyncControlPlan` 4.367 us; `workspaceSyncAfterTarget` current
1.268 us.

Route/method, stored status selection and bindingID scoping, mode input
validation, manual/automatic eligibility, busy/warm records, control request
construction, outcome/record/syncedAt selection and error envelopes now run in
Blood; storage reads/writes, locks, clocks, token retrieval, GitHub/public head
fetch, control HTTP calls, `AbortSignal` timers, schedule/cancel effects and
`Response` construction stay in TypeScript. The unbound GET default crosses
the boundary twice without storage I/O; full request paths cross several times
and remain under 28 us with mocked dependencies.

### Wave added on 2026-12-24 (turn reply plans and passive routes)

Warmed same-process comparison against the original TypeScript archived from
`git archive HEAD` with identical mocked store, usage, work-order and delivery
controls and fixed state fixtures. 88 differential cases matched exactly,
including response status/headers/body text and field order, for static
receipts, queue entries/receipts, replay/conflict/expired/refused decisions,
queue refusal/acceptance bodies, cancel plans, reply/status projections,
passive route classification and decoding, transfer-source gates and reply-fit
boundaries. Benchmark inputs give the operation cost difference; the tiny pure
helpers are dominated by the wasm JSON boundary while the async multi-call
paths stay under 50 us.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `queuedEntry` | 0.038 us | 2.168 us | 56.46x |
| `queuedEntryReceipt` | 0.013 us | 1.534 us | 118.69x |
| `workRunTransferReplyFits("hello")` | 0.111 us | 0.291 us | 2.63x |
| `turnExpiredReceipt` | 0.235 us | 1.381 us | 5.89x |
| `turnConflictReceipt` | 0.271 us | 1.502 us | 5.55x |
| `queueRefusalReceipt` | 0.338 us | 1.856 us | 5.50x |
| `queueAcceptedReceipt` | 5.968 us | 15.607 us | 2.62x |
| `turnReplayReceipt` (queued) | 16.949 us | 26.425 us | 1.56x |
| `cancelTurn` (accepted) | 0.488 us | 2.220 us | 4.55x |
| `turnReplyReceipt` (retained) | 0.678 us | 3.281 us | 4.84x |
| `turnStatusReceipt` (completed + settlement/retry) | 38.118 us | 47.447 us | 1.24x |
| `passiveReadRoute` slack engagement | 0.776 us | 2.535 us | 3.27x |
| `passiveReadRoute` transfer source | 3.259 us | 9.896 us | 3.04x |
| `passiveReadRoute` cancel | 0.807 us | 2.883 us | 3.57x |

Direct warmed wasm timings (20,000 iterations): `turnQueuedEntry` 1.942 us;
`turnQueuedEntryReceipt` 1.477 us; `turnReceiptPlan` 1.193 us;
`turnRefusedPlan` 1.179 us; `turnReplayPlan` 5.942 us; `turnQueueRefusal`
1.529 us; `turnQueueAccepted` 4.974 us; `turnCancelPlan` 1.681 us;
`turnReplyPlan` 1.059 us; `turnIdPlan` 0.712 us;
`turnStatusProjection` 7.328 us; `turnRoutePlan` 0.895 us;
`turnTransferReplyFits` 0.264 us; `turnTransferSourcePlan` 2.010 us.

Queue entry projection, receipt fragments, replay/conflict/expired decisions,
queue refusal/acceptance body construction, cancel plans, output availability,
completion/settlement/retry ownership, decoded-id and route decisions,
transfer-source eligibility and reply-fit checks now run in Blood; Request/
Response/headers, URL decode/JSON parse, store/usage/work-order reads, SHA-256
hashing, existing turn/work-progress projections, branch receipt/turn-list
reads and replay/work-order orchestration stay in TypeScript. The response
paths cross the boundary several times and stay under 48 us with mocked
dependencies.

### Wave added on 2026-12-24 (same-turn retry decisions)

Warmed same-process comparison against the original TypeScript archived from
`git archive HEAD` with identical mocked store, runtime, delivery and job
seams, a fixed clock and mocked prompt outcomes. A 37-scenario differential run
(active match/mismatch/absent/prompted, resume not-due/due/prompted/missing
session/baseline fallback, deliver success/failure/non-Error/event-reject/limit,
retry terminal/no-turn/no-cancel/cancelled, schedule first/no-reservation/
last-message-id/missing-id/empty-id/attempt increments/stale retry/exhausted/
whitespace/failure field order/count-event reject, and inactive retries)
matched exactly: return values, patch/event/log/job fields and field order,
host-call order and exact log payloads (ignoring the log timestamp).

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `active` | 0.159 us | 4.146 us | 26.08x |
| `resume` (backoff wait) | 1.887 us | 16.398 us | 8.69x |
| `resume` (deliver success) | 0.384 us | 13.133 us | 34.19x |
| `resume` (deliver failure + log) | 2.725 us | 15.814 us | 5.80x |
| `retry` (schedule) | 3.158 us | 12.550 us | 3.97x |
| `retry` (attempts exhausted) | 1.551 us | 9.386 us | 6.05x |
| `retry` (terminal failure) | 0.188 us | 2.235 us | 11.88x |

Direct warmed wasm timings (20,000 iterations): `turnRetryActive` 2.615 us;
`turnRetryResumePlan` 3.219 us; `turnRetryGate` 3.704 us;
`turnRetrySchedulePlan` 6.481 us; `turnRetryDeliveryPlan` 4.794 us;
`turnRetryDeliverySuccessPlan` 2.351 us;
`turnRetryDeliveryFailurePlan` 5.141 us.

Active retry selection, resume/backoff/baseline decisions, retry eligibility
gates, schedule planning (patch, counter, event, log and job payload), delivery
prompt plans and success/failure patch plans now run in Blood; store patches
and turn lookups, runtime `withClient` prompts and startup metadata, delivery
count/events, `jobs.schedule`, logging, clocks, error extraction/truncation and
orchestration stay in TypeScript. The async paths cross the boundary one to
three times and remain under 17 us with mocked I/O.

### Wave added on 2026-12-24 (conversation turn observation decisions)

Warmed same-process comparison against the original TypeScript archived from
`git archive HEAD` with identical mocked store, storage, scheduler, admissions,
pump, settings and missing-session seams, a fixed clock and captured logs. A
27-scenario differential run (stale payload/current/upgrades, fence mismatch and
missing outcome skip, all busy sources, dispatched phase resume and ordinary
poll, stale settlement undispatched/dispatched, stale timeout
undispatched/dispatched/already-reported/fresh-tool-activity, pump settled
closed/dispatched, pump pending retry/streaming/settings-error/store-error,
missing-session handled/rethrown, and stop observation missing/current/
queued-reserved/session-mismatch/run-start-missing-null) matched exactly:
return values, exceptions, host-call order and arguments, store/storage mutations
and exact log payload field order (ignoring the log timestamp).

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `run` skip stale payload | 0.500 us | 1.474 us | 2.95x |
| `run` busy | 0.851 us | 4.197 us | 4.93x |
| `run` ordinary poll | 1.999 us | 10.937 us | 5.47x |
| `run` pending retry poll | 1.750 us | 13.042 us | 7.45x |
| `run` settled dispatched poll | 1.800 us | 14.581 us | 8.10x |
| `run` stale timeout reported | 1.371 us | 9.937 us | 7.25x |
| `readStopObservation` current idle | 0.235 us | 3.681 us | 15.68x |

Direct warmed wasm timings (20,000 iterations): `conversationTurnObservationActiveTurn`
2.626 us; `conversationTurnObservationFreshActivity` 2.209 us;
`conversationTurnObservationExpectsOutcome` 1.950 us;
`conversationTurnObservationPayloadFences` 1.965 us;
`conversationTurnObservationPayloadStale` 0.591 us;
`conversationTurnObservationShouldSkip` 2.261 us;
`conversationTurnObservationBusyPlan` 0.975 us;
`conversationTurnObservationResumeDispatched` 1.291 us;
`conversationTurnObservationStalePlan` 1.507 us;
`conversationTurnObservationSettlementPlan` 2.195 us;
`conversationTurnObservationTimeoutPlan` 2.464 us;
`conversationTurnObservationTimeoutLog` 1.798 us;
`conversationTurnObservationSettledOutcome` 1.367 us;
`conversationTurnObservationPendingRetryPlan` 2.315 us;
`conversationTurnObservationPollPlan` 1.551 us;
`conversationTurnObservationPumpBranch` 0.566 us;
`conversationTurnObservationRunError` 0.585 us;
`conversationTurnObservationStop` 2.901 us.

Active observation turn selection, fresh tool-activity cutoffs, provider-outcome
expectation, payload fence/staleness/skip precedence, busy/resume-dispatch
decisions, stale/settlement/timeout plans, pump/error branches, pending-retry
backoff, streaming/settings poll cadence and stop-observation projection now run
in Blood; store and storage reads/writes, scheduler/runtime-upgrade fences,
admissions/pump/deferred-stop calls, timers and clocks (`Date.now`), logging,
counters, missing-session settlement and orchestration stay in TypeScript. The
async paths cross the boundary one to eight times and remain under 15 us with
mocked I/O.

### Wave added on 2026-12-24 (conversation budget reservation decisions)

Warmed same-process comparison against the original TypeScript archived from
`git archive HEAD` with identical mocked store, storage, Settings fetch, jobs,
fixed clock and UUID sequence. A 93-scenario differential run (acquire ensure
failures, already-dispatched truthy projection, reserve network failures,
unreadable responses, 429 finite normalization/formatting, 409 legacy/retired/
other clears and fallbacks, non-OK messages, grant validation/date grammar,
save failure/throw, dispatch no-date/errors/marked true/false/queue/session
observation/cancel/observe failures/WorkspaceRevisionBlocked rethrow, release
no-date/store/mismatch skips, fetch/non-OK/unreadable, retirement validation
boundaries and clear results) matched exactly: return values, exceptions,
host-call order and arguments, store/storage mutations and request bodies.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `acquire` granted | 0.999 us | 9.729 us | 9.74x |
| `acquire` denied | 0.803 us | 6.358 us | 7.91x |
| `acquire` unavailable | 0.789 us | 4.097 us | 5.19x |
| `markDispatched` observe | 10.537 us | 14.308 us | 1.36x |
| `release` valid | 0.747 us | 7.266 us | 9.72x |

Direct warmed wasm timings (20,000 iterations):
`budgetReservationAcquirePlan` 1.301 us;
`budgetReservationAcquireResponse` 3.019 us;
`budgetReservationAcquireSaved` 0.994 us;
`budgetReservationMarkDispatchedPlan` 1.113 us;
`budgetReservationMarkDispatchedObserve` 1.946 us;
`budgetReservationReleasePlan` 2.035 us;
`budgetReservationReleaseResponse` 2.849 us.

Acquire ownership/response decisions, 429/409/unavailable classification and
number formatting, grant save decisions, dispatch date/observation plans and
release ownership/request/retirement decisions now run in Blood; store/storage
I/O, Settings fetch, random UUIDs, clocks, error message extraction,
WorkspaceRevisionBlocked handling, mutateConversation and orchestration stay in
TypeScript. Acquire/release cross the boundary up to three times and
markDispatched twice; the async paths remain under 15 us with mocked I/O.

### Wave added on 2026-12-24 (conversation accounting cutover decisions)

Warmed same-process comparison against the original TypeScript archived from
`git archive HEAD` with identical mocked store, usage ledger, runtime port,
proof/recordProof, runtime client log stream, Settings fetch and policy/config
seams. A 73-scenario differential run (happy previews and preview responses,
all local/ledger/inspect blockers, missing session skipping the client, ledger
failure/holds/blockers/receipt truthiness, partial/null/falsy reservations,
every proof failure and persistence flag, proof fetch/client/policy/session/log
failures, timing/execution/step/backward-cursor combinations, marker-ahead and
marker-without-rows watermarks, 26 malformed row/fence/sync/watermark/ordering
log errors, mixed/null/missing date sorting, store failure 503, recovered/
different/primitive receipts, blocked/changed plans, fixed/sequence ledger
changes, forward requests, unreadable response bodies, Settings failure and
ledger failure 503s) matched exactly: preview objects and SHA-256 planIDs,
snapshot field order and hashes, blockers/order/uniqueness, host-call order,
proof records, Settings request bodies, response statuses/bodies and error
messages.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `previewData` (mocked I/O) | 104.80 us | 166.42 us | 1.59x |
| `apply` forwarded (mocked I/O) | 80.10 us | 228.45 us | 2.85x |

Direct warmed wasm timings (5,000 iterations):
`accountingCutoverProofCheck` 6.524 us;
`accountingCutoverLogRow` 8.659 us;
`accountingCutoverLogFinish` 4.209 us;
`accountingCutoverInspectDecide` 7.979 us;
`accountingCutoverPreviewBuild` (2 rows) 37.086 us;
`accountingCutoverPreviewPlan` 19.671 us;
`accountingCutoverPreviewResponse` 1.303 us;
`accountingCutoverApplyLedger` 1.873 us;
`accountingCutoverApplyPlan` 21.050 us;
`accountingCutoverApplyResponse` 2.197 us;
`accountingCutoverErrorResponse` 0.992 us.

Preview local/ledger blockers, runtime proof validation, the durable log state
machine, session inspection blockers/status projection, ordered unique
blockers, snapshot/row projection/sorting, plan and response shapes, apply
receipt/plan decisions, cutover request payload, response passthrough and 503
envelopes now run in Blood; store/usage/runtime reads, log streaming, proof
fetch/verification/recordProof, WebCrypto SHA-256/`TextEncoder`, locks,
clocks/timeouts, Settings fetch and orchestration stay in TypeScript. Preview
crosses the boundary once per streamed row plus four fixed calls and apply
crosses up to six, staying under 250 us with mocked I/O.

### Conversation runtime-upgrade differential and timings

A 50-scenario differential run compared the archived
`git archive HEAD` `src/conversation/runtime-upgrades.ts` with the Blood-backed
wrapper in the same Bun process with a fixed clock and mocked storage/store,
ledger, recovery, runtime/container/lease/checkpoint, R2 and control-port
seams. Every scenario matched exactly in response status and raw JSON text
(field order included), host-call trace and stored state: pending absence/
malformed/ownership/valid, hasPending, resuming, live gates, draft blockers
(all blocker strings and 503/409 status, long-image regex without the 2048
parse cap, evented variant), preview pending resume allow/deny and ledger/state
blockers, preview preview-then-apply success, planID mismatch, capture
failure, port/restore/probe/proof failures, replay, pending mismatch, resume
blocker, container/target/stop/lease failures, receipt missing/mismatch,
archive verification failure, prepare failure, and checkpoint success/missing
part.

Direct warmed wasm timings (5,000 iterations):
`conversationRuntimeUpgradePendingLookup` 13.106 us;
`conversationRuntimeUpgradeHasPending` 0.729 us;
`conversationRuntimeUpgradeLiveGate` 0.967 us;
`conversationRuntimeUpgradePreviewPending` 7.869 us;
`conversationRuntimeUpgradeResumeBlocked` 8.175 us;
`conversationRuntimeUpgradePlanBlockers` 4.834 us;
`conversationRuntimeUpgradeLocalSnapshotPayload` 2.797 us;
`conversationRuntimeUpgradePlanCorePayload` 2.612 us;
`conversationRuntimeUpgradePlan` 6.734 us;
`conversationRuntimeUpgradeProofCheck` 1.737 us;
`conversationRuntimeUpgradeRuntimeAvailability` 0.765 us;
`conversationRuntimeUpgradeQuiescenceProofGate` 1.248 us;
`conversationRuntimeUpgradeAfterCheckpointGate` 1.528 us;
`conversationRuntimeUpgradePreviewDraftResponse` 1.173 us;
`conversationRuntimeUpgradePreviewErrorResponse` 0.430 us;
`conversationRuntimeUpgradeErrorResponse` 0.894 us;
`conversationRuntimeUpgradeApplyPlanDecision` 0.992 us;
`conversationRuntimeUpgradeApplyReplay` 1.781 us;
`conversationRuntimeUpgradeApplyPendingDecision` 3.085 us;
`conversationRuntimeUpgradeApplyContainerGate` 1.288 us;
`conversationRuntimeUpgradeApplyReceipt` 1.234 us;
`conversationRuntimeUpgradeApplyErrorResponse` 0.787 us;
`conversationRuntimeUpgradeCheckpointGate` 0.794 us;
`conversationRuntimeUpgradeQuiescenceFailure` 0.426 us.

Pending lookup/ownership, preview/resume gates, plan blockers, snapshot
projection, plan-core/plan assembly, proof checks, quiescence/after-checkpoint
gates, preview/apply/receipt/checkpoint decisions and every fixed error envelope
now run in Blood; store/storage, runtime/container/lease/checkpoint calls,
control-port fetch/JSON, `verifyAccountingPolicy`, WebCrypto SHA-256, locks,
clocks, error message extraction and orchestration stay in TypeScript.

### Wave added on 2026-12-24 (conversation delivery-control decisions)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD` with a fixed clock, deterministic UUIDs and mocked
store/storage/provider/job/event seams; returned results, storage snapshots,
call order and storage operation order matched exactly across 31 differential
scenarios covering schedule plans, steer gates/outcomes, stop queue/interrupt/
cold-stop fences, resume/claim/record, cancel decisions and stop messages.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, microseconds per
call):

| Operation | Blood via wasm |
| --- | ---: |
| `deliverySchedulePlan` | 5.286 us |
| `deliveryRefusal` | 1.109 us |
| `deliverySteerText` | 0.702 us |
| `deliverySteerActive` | 2.971 us |
| `deliverySteerOutcome` | 0.962 us |
| `deliveryStopDecision` | 3.095 us |
| `deliveryInterruptTarget` | 3.706 us |
| `deliveryInterruptDefer` | 2.009 us |
| `deliveryPrepareGate` | 3.970 us |
| `deliveryQueuePlan` | 3.692 us |
| `deliveryQueueOutcome` | 1.654 us |
| `deliveryInterruptResponse` | 2.059 us |
| `deliveryCancelDecision` | 1.000 us |
| `deliveryClaimDeferred` | 5.420 us |
| `deliveryRecordIntent` | 3.001 us |
| `deliveryStopMessage` | 1.554 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `stopMessage` | 0.011 us | 1.544 us | 144.58x |
| `scheduleDeliveryJobs` (mocked scheduler) | 0.244 us | 5.854 us | 24.0x |

Both functions were sub-0.3 us in TypeScript and are called on rare control
paths, so their ratio is the fixed JSON/wasm crossing cost (about 1.5–6 us
absolute). Steer, stop, resume and cancel flows cross the boundary for each
ordered decision but matched the original TS call/storage-effect sequence
exactly under fixed clock/UUID differential tests; storage transactions, locks,
UUID/SHA-256 work, provider calls, scheduling and events stay in TypeScript.

### Wave added on 2026-12-24 (conversation lease intent decisions)

A 44-scenario differential run compared the archived `git archive HEAD`
`src/conversation/lease.ts` with the Blood-backed wrapper in the same Bun
process with mocked storage transactions/settings fetch/Jobs/identity,
captured telemetry and spans, and an advancing deterministic clock (one tick
per `Date.now` call). Returned values, thrown error messages, storage
operation traces, stored record key order/values (including explicit
undefined `errorCode`), job schedule/cancel calls, advisory counter calls,
telemetry inputs and span attributes matched exactly across ensureHeld
disabled/released/cached/expired/malformed branches, renew/releaseAfterStop/
releaseUnused/maintain gates, acquire success/network/non-OK/429/counter
failure/ack validation, and release success/failure/lost-ack/zero-start
retry paths.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5,000
iterations, microseconds per call):

| Operation | Blood via wasm |
| --- | ---: |
| `conversationLeaseConstants` | 0.988 us |
| `conversationLeaseStatus` | 2.966 us |
| `conversationLeaseEnsureHeld` | 1.592 us |
| `conversationLeaseDisabledRelease` | 1.320 us |
| `conversationLeaseCurrent` | 2.280 us |
| `conversationLeaseExpiry` | 0.831 us |
| `conversationLeaseRenew` | 1.433 us |
| `conversationLeaseMaintain` | 1.405 us |
| `conversationLeaseReleasedBranch` | 4.171 us |
| `conversationLeaseReleasePending` | 3.930 us |
| `conversationLeaseStopGate` | 0.825 us |
| `conversationLeaseStopDecision` | 0.743 us |
| `conversationLeaseReleaseUnusedGate` | 0.730 us |
| `conversationLeaseReleaseStart` | 1.939 us |
| `conversationLeaseReleaseUnchecked` | 5.998 us |
| `conversationLeaseAcknowledges` | 0.919 us |
| `conversationLeaseAcquireStart` | 3.102 us |
| `conversationLeaseAcquireOutcome` | 4.234 us |
| `conversationLeaseReleaseOutcome` | 3.911 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed; original TS
from `git archive HEAD`):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `ensureHeld` (cached acknowledgement) | 3.795 us | 10.799 us | 2.85x |
| `releaseAfterStop` (disabled, no record) | 0.383 us | 2.187 us | 5.70x |
| `status` (valid record) | 1.821 us | 2.652 us | 1.46x |

These are low-frequency lease maintenance paths; absolute cost stays under
11 us per wrapper call. Record parsing/status validation reuses
`lease-state.blood`; storage transactions, Settings fetch/JSON parsing,
`AbortSignal` timeouts, job schedule/cancel, counters, telemetry emission,
`withSpan`, clocks, the serialization queue and orchestration stay in
TypeScript.

### Wave added on 2026-12-24 (conversation admission decisions)

A 76-scenario differential run compared the archived `git archive HEAD`
`src/conversation/admissions.ts` with the Blood-backed wrapper in the same Bun
process using mocked storage transactions, store, budget/session/automation,
job, prompt, settings, delivery and waitUntil seams with deterministic UUIDs and
both a fixed clock and an advancing one-tick-per-`Date.now` clock. Returned
values, thrown messages, storage operation traces, stored state snapshots
(including explicit undefined keys), scheduled jobs, session/prompt/verify/
budget/blockOwned calls, counters, delivery events/posts and telemetry envelopes
(excluding wall-clock `at`) matched exactly across enqueue/branch/waiting/
duplicate/conflict/expired, replace and admission-in-progress, recovery/upgrade/
maintenance gates, queue-full and turn-abandon plans, claim/drain gates, head
timing/phase/dispatched fences, session selection, failure precedence (model/
revision/capacity/retry/fail), finish-failed, revision release/block,
automation verify/hold reconciliation/disposition classification/cleanup,
budget denied/conflict/unavailable/already-dispatched/granted, dispatch marker
retry/scope/ambiguous/success, recordAccepted success/job-failure,
resumeDispatched, startRun and scheduleQueuedRetry.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5,000 iterations,
microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `admissionIsBusyPhase` | 0.601 us | `admissionExistingBranch` | 4.480 us |
| `admissionEnqueueGate` | 0.723 us | `admissionEnqueuePrepare` | 6.924 us |
| `admissionEnqueueBlockedGate` | 0.760 us | `admissionBranchGate` | 3.647 us |
| `admissionWaitingDecision` | 5.405 us | `admissionBeginPlan` | 2.884 us |
| `admissionStoreJob` | 2.463 us | `admissionAcceptedEffect` | 1.800 us |
| `admissionQueuedNotice` | 3.932 us | `admissionScheduleRetryPlan` | 3.605 us |
| `admissionWakeHeadTarget` | 2.543 us | `admissionWakeHeadPlan` | 1.655 us |
| `admissionBlockRevisionPlan` | 1.146 us | `admissionClaimStateBlocked` | 1.679 us |
| `admissionClaimStartPlan` | 4.243 us | `admissionClaimHeadEligible` | 3.856 us |
| `admissionClaimHeadTime` | 4.102 us | `admissionQueuedSessionPlan` | 3.411 us |
| `admissionSessionFailureDecision` | 3.369 us | `admissionFinishFailedPlan` | 7.131 us |
| `admissionReleaseRevisionGate` | 5.001 us | `admissionReconcileStart` | 1.713 us |
| `admissionReconcileLocal` | 1.343 us | `admissionClassifyAcquiredPre` | 1.650 us |
| `admissionAutomationBlockPlan` | 3.913 us | `admissionBudgetDeniedRetryPlan` | 4.103 us |
| `admissionReserveDecision` | 4.606 us | `admissionAfterMarkerPlan` | 0.671 us |
| `admissionDispatchAmbiguousPlan` | 4.866 us | `admissionDispatchSuccessPlan` | 2.879 us |
| `admissionBookkeepingFailurePlan` | 3.073 us | `admissionAcceptedSettledPlan` | 2.868 us |
| `admissionStartRunTimePlan` | 1.625 us | `admissionStartRunPlan` | 15.312 us |
| `admissionTurnStartedTelemetry` | 2.304 us | | |

Every admission decision is now pure Blood policy; `src/conversation/admissions.ts`
retains storage/store transactions and `mutateConversation`, locks and claim
scope, UUIDs, clocks, error message extraction, `verifyRevision`, session,
prompt, settings, startStream, job scheduling, delivery/telemetry emission,
budget/session/automation calls and orchestration. The shared
`errorMessage` extraction was consolidated onto `conversation/mutation.ts`
across control-plane, provider-onboarding, recovery-actions and turn-execution
where duplicated copies had been growing the DRY baseline (tightened from
51/410 to 45/368 at the 40-token threshold).
