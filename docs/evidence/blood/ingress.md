# Messages, checkpoints, Slack and control plane

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](workspace.md) · [Next](review.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 2607–3043.
Results and references to “current” apply to the revisions described below.

- [message-pipeline decisions](#wave-added-on-2026-12-24-message-pipeline-decisions)
- [checkpoint archive decisions](#wave-added-on-2026-12-24-checkpoint-archive-decisions)
- [source-checkpoint decisions](#wave-added-on-2026-12-24-source-checkpoint-decisions)
- [Slack adapter decisions](#wave-added-on-2026-12-24-slack-adapter-decisions)
- [conversation automation decisions](#wave-added-on-2026-12-24-conversation-automation-decisions)
- [control-plane decisions](#wave-added-on-2026-12-25-control-plane-decisions)
- [operator reconciliation decisions](#wave-added-on-2026-12-25-operator-reconciliation-decisions)
- [conversation image-selection decisions](#wave-added-on-2026-12-25-conversation-image-selection-decisions)

## Migration notes

### Wave added on 2026-12-24 (message-pipeline decisions)

A 115-scenario differential run compared the archived `git archive HEAD`
`src/conversation/message-pipeline.ts` with the Blood-backed wrapper in the same
Bun process using mocked store/admission/delivery-control/session/budget/recovery/
grant seams, a fixed clock and deterministic UUIDs. Returned status bodies (as
exact serialized text), thrown error names/messages, and operation traces
(storage reads/writes, admission claim/enqueue/record/resume calls, budget and
session calls, prompt/deliver/count/settings/startStream effects, grant lookup
and reservation calls) matched exactly across intake validation ordering,
JS trim/whitespace and string-coercion key boundaries, work-order/model/grant
precedence, maintenance gate ordering, queue/replay/conflict/expired flows,
steer/interrupt/duplicate delivery, budget refusals, session failure classes,
prompt ambiguity, effect descriptor order and streaming selection. The module
reuses `work_order.blood`, `turn_model.blood`, `native_check_grants.blood`,
`turns.blood`, `turn_replies.blood` and `conversation_admissions.blood` helpers
instead of duplicating those rules; intake/projection decisions now share one
`message_identity_plan` call and the ordered effect plans replace inline
branching while TypeScript keeps I/O, clocks, UUIDs, SHA-256 digests, error
classes and `Response` construction.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 2000 iterations,
### Wave added on 2026-12-24 (checkpoint archive decisions)

An 80-scenario differential run compared the archived `git archive HEAD`
`src/conversation/checkpoints.ts` with the Blood-backed wrapper in the same Bun
process with mocked store, Durable Object transaction, R2 bucket paging/streams,
container control responses, retry/count/deliverError ports and a deterministic
advancing clock. Returned values, thrown error names/messages, stored state key
order (including explicit undefined markers), telemetry envelopes (timestamps
normalized), bucket/control/store effects, streamed bytes and clock-call
interleaving matched exactly across legacy numeric/fixed/paged selection,
manifest workspace/state/stateless selection and missing-part errors, recorded
checkpoint selection, split verification precedence (plaintext, encrypted
requirement, env denial, incomplete, invalid metadata, missing/mismatched
objects, empty and oversized streams), legacy buffer/stream capture and prune,
split capture both-parts/404/skipped/fallback/empty-header flows, crypto-key
failure and runtime-use wrapper, source quiescence gates, retry no-op/phase/
abandon/deliverError rejection/recovered/attempt increment, paginated objects
and deleteAll, prune retention/delete order, require-part lookups/misses,
upload modes/metadata/head verification, legacy/state/workspace response
branches, crypto/keyId/decrypt gates and encoded archive request URLs.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5,000 iterations,
microseconds per call):

| Operation | Blood via wasm |
| --- | ---: |
### Wave added on 2026-12-24 (source-checkpoint decisions)

A 74-scenario differential run compared the archived `git archive HEAD`
`src/conversation/source-checkpoint.ts` with the Blood-backed wrapper in the same
Bun process using mocked store/bucket/container/decrypt/archive-key/prefix ports, a
deterministic advancing clock and fixed UUID. Response status, headers, bodies
(including binary download bytes), thrown error names/messages/codes, stored state
key order (including the explicit undefined marker on publication), bucket/control/
store/prefix/decrypt effect order and clock-call interleaving matched exactly across
path classification, route method/allow precedence, capture-warm error/status
responses and capture-warm rejection, status projections (matching binding/base,
public receipt key order, strict pending, activity after capture, failure and
restore-record projections), `checkpointFailure` timeout/deadline/non-Error/size-limit
precedence, capture request URL/body/header/timeout/redirect plans, 413/504/non-OK
control responses, baseline/parse/base-mismatch/binding-changed/plaintext-denied/
put-error publication failures and old-key replacement, verification gates (key
prefix, plaintext policy laziness, missing object, metadata mismatch, read/decrypt
unavailable, length/digest mismatch), restorable success/failure, download
plan/recheck race and 404/409/503 error mapping.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5,000 iterations,
microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `constants` | 1.917 us | `isPath` | 0.505 us |
| `status` | 15.374 us | `failure` | 0.996 us |
| `route` | 1.003 us | `captureGate` | 0.666 us |
| `captureRequest` | 3.993 us | `captureResponse` | 0.744 us |
| `baseGate` | 0.671 us | `bindingGate` | 5.748 us |
| `bindingBound` | 5.102 us | `patchKey` | 1.263 us |
| `sourceRecord` | 2.539 us | `captureFailurePatch` | 1.130 us |
| `publishedPatch` | 3.512 us | `keyGate` | 1.054 us |
| `objectGate` | 0.871 us | `lengthGate` | 0.580 us |
| `digestGate` | 0.877 us | `readFailure` | 0.391 us |
| `publicSource` | 2.805 us | `matching` | 6.235 us |
| `downloadPlan` | 6.886 us | `downloadRecheck` | 6.253 us |
| `downloadHeaders` | 1.215 us | `downloadError` | 0.716 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed; original TS from
`git archive HEAD`, in-memory state):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `isSourceCheckpointPath` | 0.051 us | 0.470 us | 9.18x |
| `sourceCheckpointStatus` | 0.287 us | 8.921 us | 31.08x |
| `checkpointFailure` | 0.192 us | 1.275 us | 6.63x |

These early paths are dominated by JSON/wasm crossing cost (about 0.4–1 us for
scalar decisions; status/matching projections scan a full state object).
Source-checkpoint request/route, capture response, verification, publish and
download policies now live in `source_checkpoint.blood`; patch limits and filenames
reuse `workspace_patch.blood`, archive metadata reuses `checkpoints.blood`,
`parseSourceRestoreFailure` now lives in `workspace_source_checkpoint.blood` (see
the later workspace source-checkpoint wave), and store/R2/container I/O,
streams/timers, archive crypto/keys, SHA-256 hashing, clocks (`Date.now`),
error classes/throws and orchestration stay in TypeScript.

### Wave added on 2026-12-24 (Slack adapter decisions)

A 138-scenario differential run compared the archived `git archive HEAD`
`src/conversation/slack-adapter.ts` with the Blood-backed wrapper in the same
Bun process with mocked store, admissions, budget, sessions, controls, runtime,
memory, workspace-command, Slack fetch/API and clock seams, plus a 36-scenario
post-refactor rerun. Returned response status/body text, thrown error messages,
host-call order and arguments, stored state (including explicit undefined patch
keys), posted Slack bodies (JSON field order included), fetch request bodies and
queued/dispatched turn descriptors (ignoring random turn ids/timestamps) matched
exactly across image compatibility and image-model selection, chunked posting
(chunk boundaries, block vs chunk branches, empty/absent thread timestamps),
final-reply text/Markdown bodies, limits and acknowledgements, Slack API
success/429 retry/attempt-limit/non-OK/error/missing-token paths, permission
cards (inspection/shell/unknown actions, missing request id/resources escaping),
`requireIdle` precedence, `usageText` history and fixed-point boundaries,
`changeModel`/`changeSession` validation and reset patches, workspace briefs
and retention prompts, prompt context/memory assembly, `requestStop` and
`updateStopNotice` gates/bodies, `deliverToSlack` dispatch ordering, and full
`onEvent` hello/ignore/duplicate/command/upgrade/queue-full/readiness-failure/
image-context/reservation-refusal branches. One difference found during the
differential was fixed: the usage heading needed its trailing `*`. A second
differential rerun after extracting the queue/reservation/delivery helpers
matched all 36 scenarios.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `imageCompatibilityMessage` | 1.484 us | 2.441 us | 1.65x |
| `usageText` (mocked settings/usage) | 0.411 us | 3.432 us | 8.35x |
| `requireIdle` (idle mocked) | 1.026 us | 2.330 us | 2.27x |
| `postChunked` (short text) | 0.657 us | 4.061 us | 6.18x |
| `postPermission` (shell card) | 1.394 us | 23.812 us | 17.09x |
| `postFinalReply` (text) | 6.352 us | 10.155 us | 1.60x |
| `postFinalReply` (markdown) | 5.262 us | 10.102 us | 1.92x |
| `onEvent` (ignored missing text) | 0.455 us | 2.453 us | 5.38x |

The full mocked admitted-prompt path is dominated by existing async turn
digest/WebCrypto work (56.97 ms original vs 57.69 ms Blood, 1.01x), so the added
wasm crossings are negligible there.

Direct warmed wasm timings (Bun 1.4.4, macOS arm64, 5,000 iterations via the
typed portal, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `slackAdapterPrecheck` | 2.164 us | `slackAdapterSessionPatch` | 10.956 us |
| `slackAdapterTarget` | 1.153 us | `slackAdapterTurn` | 3.204 us |
| `slackAdapterRoute` | 1.479 us | `slackAdapterStopGate` | 1.580 us |
| `slackAdapterWorkspaceServices` | 1.108 us | `slackAdapterStopPostBody` | 2.146 us |
| `slackAdapterMessage` | 0.995 us | `slackAdapterStopStoreNotice` | 1.792 us |
| `slackAdapterReservationDecision` | 1.132 us | `slackAdapterStopNoticeGate` | 1.838 us |
| `slackAdapterImageSelection` | 1.678 us | `slackAdapterStopUpdateBody` | 1.753 us |
| `slackAdapterImageCompatibility` | 2.347 us | `slackAdapterDeliveryAction` | 0.861 us |
| `slackAdapterSecureAccessBrief` | 1.045 us | `slackAdapterPostChunked` | 3.460 us |
| `slackAdapterRetentionPrompt` | 1.227 us | `slackAdapterFinalReply` | 2.330 us |
| `slackAdapterWorkspaceBrief` | 1.485 us | `slackAdapterFinalReplyAck` | 0.916 us |
| `slackAdapterPromptContext` | 4.084 us | `slackAdapterPermissionPost` | 23.038 us |
| `slackAdapterPromptFinal` | 1.238 us | `slackAdapterApiRetry` | 1.290 us |
| `slackAdapterAccessIdentity` | 2.746 us | `slackAdapterApiResult` | 1.164 us |
| `slackAdapterWorkspaceContext` | 1.019 us | `slackAdapterControlEventId` | 0.954 us |
| `slackAdapterErrorText` | 0.983 us | `slackAdapterUsageText` | 2.635 us |
| `slackAdapterQueueFailure` | 1.864 us | `slackAdapterSessionDetail` | 2.557 us |
| `slackAdapterQueueResult` | 2.154 us | `slackAdapterRequireIdle` | 1.063 us |

Event classification, mention stripping, command parsing, target/event routing,
workspace-gating, brief/prompt assembly, access identity/context, image
compatibility, admission/refusal/queue/error/usage text, session/turn/patch
plans, stop-notice and delivery plans, permission cards, chunking, final-reply
bodies and Slack API retry/result decisions now run in Blood; Slack HTTP/Web API
clients and network calls, `Request`/`Response`, store/storage/DO reads and
writes, runtime/container/OpenCode/session I/O, clocks (`Date.now`),
`crypto.randomUUID`, SHA-256 digests, error classes and orchestration stay in
TypeScript. Shared Blood rules reused instead of duplicating: `mrkdwn_escape`,
`format_slack_context_value` and `chunk_text_units` (`adapters_slack.blood`),
`parse_slack_command_value` (`slack_command_format.blood`),
`format_model_suggestions` (`slack_images.blood`),
`valid_workspace_access_actor` (`workspace_access.blood`),
`admission_failure_guidance_for` (`work_progress.blood`),
`is_terminal_turn`/`new_turn` (`turns.blood`),
`delivery_stop_message_value` (`delivery_controls.blood`),
`retry_after_seconds` (`backoff.blood`), `js_number_to_string`
(`slack_forms.blood`), `REPOSITORY_INSPECTION`
(`repository_inspection.blood`) and `trim_js` (`abi.blood`). The largest
measured Blood decision is the full permission card at 23 us; most calls stay
between 0.9 and 4.1 us.

### Wave added on 2026-12-24 (conversation automation decisions)

A 25-scenario differential run compared the archived `git archive HEAD`
`src/conversation/automations.ts` with the Blood-backed wrapper in the same
Bun process using mocked Durable Object storage/transactions, scope/turn/delivery
seams, a fixed clock, deterministic UUIDs and mocked Slack metadata fetches.
Returned values, `Response` status/headers/bodies, exact response field order,
stored snapshots and ordered seam calls matched exactly across route/method
precedence, control detection, scope/work-scope/verification gates, strict
rule-fence and manual-run validation, stale schedule/save fences, Slack opt-in
and destination errors, stored record preparation and prior-run retention,
public/manual-run projection, bounded history limits, occurrence and explicit
admission receipts, queue owners, wake/arm/next-wake plans, ready/outcome
delivery gates, destination checks, blocked/note-settled/delivery-failure run
plans, stranded-delivery repair, exhausted delivery attempts, status views and
index slicing, destination verification route flows and reply envelopes.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 2,000 iterations,
or 1,000 for `automationsViewStatus`; median of 3 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `automationsConstants` | 1.708 us | `automationsIsControl` | 0.686 us |
| `automationsRoute` | 1.372 us | `automationsSameScope` | 1.603 us |
| `automationsWorkScope` | 1.625 us | `automationsVerifyScopeGate` | 1.480 us |
| `automationsVerifyBinding` | 0.921 us | `automationsVerifyHead` | 0.647 us |
| `automationsParseRuleFence` | 2.031 us | `automationsParseRun` | 2.432 us |
| `automationsMatchesRule` | 2.450 us | `automationsStaleSchedule` | 2.669 us |
| `automationsSaveFence` | 4.284 us | `automationsSavedDestination` | 1.580 us |
| `automationsPrepareStored` | 5.824 us | `automationsPriorRuns` | 8.325 us |
| `automationsPublicRun` | 4.374 us | `automationsManualReplay` | 7.696 us |
| `automationsLiveReceipts` | 3.633 us | `automationsBoundedRuns` | 4.760 us |
| `automationsDeliveryStatePlan` | 6.599 us | `automationsReplyPlan` | 1.541 us |
| `automationsNextOccurrence` | 3.218 us | `automationsNextWakeProject` | 3.639 us |
| `automationsWakeGate` | 3.545 us | `automationsArmPlan` | 4.314 us |
| `automationsOccurrenceDecision` | 3.666 us | `automationsExplicitGate` | 6.903 us |
| `automationsQueueOwner` | 3.796 us | `automationsExplicitBlockedReceipt` | 8.074 us |
| `automationsScheduledReceipt` | 8.174 us | `automationsOccurrenceBlockedFull` | 7.552 us |
| `automationsAdmissionReceipt` | 9.176 us | `automationsDestinationFence` | 4.857 us |
| `automationsDestinationConfigured` | 2.143 us | `automationsDestinationSame` | 2.479 us |
| `automationsReadyGate` | 2.485 us | `automationsOutcomeGate` | 1.216 us |
| `automationsRunPending` | 5.048 us | `automationsMarkBlockedPlan` | 3.714 us |
| `automationsNoteSettledPlan` | 8.430 us | `automationsDeliveryFailurePlan` | 8.286 us |
| `automationsViewStatus` | 16.069 us | `automationsEmptyView` | 3.213 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed; original TS from
`git archive HEAD`; interleaved median of 5 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `isAutomationControl` | 0.007 us | 0.635 us | 93.05x |
| `sameAutomationScope` | 0.004 us | 1.535 us | 391.03x |
| `workAutomationScope` | 0.007 us | 1.601 us | 217.96x |
| `fetch` GET empty | 1.256 us | 5.217 us | 4.15x |
| `preview` UTC | 393.014 us | 390.948 us | 0.99x |
| `nextDeliveryAt` pending | 1.011 us | 6.005 us | 5.94x |
| `save` new rule | 54.829 us | 89.173 us | 1.63x |

The scalar pure helpers pay the fixed JSON boundary (sub-microsecond in TS,
0.6–1.6 us via wasm); full preview and save paths are dominated by TypeScript
`Intl` schedule planning and crypto, so their ratios stay near 1. Every pure
conversation-automation decision now lives in `automations.blood`;
`src/conversation/automations.ts` retains Intl scheduling, storage/DO and lock
orchestration, clocks, UUIDs, Slack/GitHub/workspace I/O, error/Response
construction and route dispatch.

### Wave added on 2026-12-25 (control-plane decisions)

A 137-scenario differential run compared the archived `git archive HEAD`
`src/conversation/control-plane.ts` with the Blood-backed wrapper in the same
Bun process using mocked Durable Object storage/transactions, store
get/peek/clear calls, OpenCode permission/form clients, admission locks,
runtime-upgrade checks, observation scheduling, secret writes and a fixed
clock. Response status/content-type/body text, thrown error names/messages/codes,
stored state (including explicit undefined markers on the observation payload),
client call order and arguments, lock ordering, telemetry envelopes
(timestamps/trace ids stripped) and storage effects matched exactly across
answer-input validation/fallback order, answer-plan state/repository-turn gates,
answer-error classification precedence, owner/session/phase and pending-form
gates, pending-forms access selection, question precheck/filtering/projection/
unavailable plans, Slack input/state gates and form selection/secret/field/
option/boolean/number parsing, permission scoped/fallback/owner-session/
reply-decision/live/error/generic-gate/scoped-result decisions, telemetry
events, repository turn resolution, reply-upgrade/form reply-vs-cancel plans,
secret sealing failures and token cache reload.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 2,000 iterations,
microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `controlPlaneConstants` | 3.018 us | `controlPlaneDenialFeedback` | 1.257 us |
| `controlPlaneAnswerInput` | 3.608 us | `controlPlaneAnswerPlan` | 4.968 us |
| `controlPlaneAnswerError` | 1.802 us | `controlPlaneOwnerGate` | 2.759 us |
| `controlPlaneQuestionsPrecheck` | 2.599 us | `controlPlaneQuestionsPlan` | 19.589 us |
| `controlPlaneSlackInputGate` | 1.642 us | `controlPlaneSlackBlocked` | 3.145 us |
| `controlPlaneSlackFormPlan` | 7.624 us | `controlPlanePermissionFallback` | 1.181 us |
| `controlPlanePermissionLivePlan` | 2.725 us | `controlPlanePermissionErrorPlan` | 1.866 us |
| `controlPlanePermissionGenericGate` | 1.128 us | `controlPlanePermissionScopedResult` | 2.160 us |
| `controlPlaneReplyFormPlan` | 4.109 us | `controlPlaneFormObservationPlan` | 3.029 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed; original TS from
`git archive HEAD`, mocked seams, fixed clock):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `answerQuestion(stale)` | 0.174 us | 0.223 us | 1.28x |
| `onSlackForm(invalid)` | 0.226 us | 0.308 us | 1.36x |
| `onPermission(unknown)` | 0.452 us | 1.707 us | 3.78x |
| `onQuestions(idle)` | 0.167 us | 0.184 us | 1.10x |
| `pendingForms(empty)` | 0.236 us | 1.171 us | 4.96x |

The scalar checks stay 1.1–1.4x original because each adds one JSON crossing;
the unknown-permission and pending-form paths cross two–three decisions and
pay the wasm boundary on each. Answer input/plan validation, denial
feedback bounds, owner/session/phase and form gates, question projection and
Slack form validation, permission telemetry/error/gate/scoped plans, reply
plans and observation payloads now live in `control_plane.blood`;
`src/conversation/control-plane.ts` retains token storage/crypto, storage/DO
reads/writes and locks, OpenCode client I/O, `SecretField` sealing, clocks
(`Date.now`), telemetry emission, error classes/throws, `Response`
construction and orchestration. Reused instead of duplicating:
`project_questions_value` (`questions.blood`), form
visibility/secret/parse/trim/JS-number helpers (`slack_forms.blood`),
`review_evidence_slice_utf16` (`workspace_review_evidence.blood`), ordered
object helpers (`conversation_admissions.blood`) and `bytes_to_hex`
(`control_auth.blood` via the portal) for token hex output.

### Wave added on 2026-12-25 (operator reconciliation decisions)

A 74-scenario differential run compared the archived `git archive HEAD`
`src/conversation/reconciliation.ts` with the Blood-backed wrapper in the same
Bun process using mocked store/usage/recovery/runAction/serialize locks,
settings GET/POST responses, deterministic quiescence client, container control
port, fixed clock and deterministic clearing. Returned status bodies (as exact
serialized text), content types, thrown errors and operation traces
(`store.get`, ledger/snapshot fetches, runtime generation checks, client
messages, settings POST bodies and clear calls) matched exactly across live and
build gates, ledger ownership/hold/retirement checks, central snapshot, basis,
budget and observed-blocker validation, recovery classification failures,
quiescence proof failures and post-quiescence snapshot/ownership changes,
observed-actual settled/first-turn/multi-assistant/compaction/prior-only/
cross-midnight/incomplete branches, acknowledged-unknown previews, existing
receipt conflicts/retirements/replays and local clear outcomes, review changes,
HTTP acknowledgement passthrough/unreadable/mismatch paths and every clear
plan/reply branch. The module reuses `recovery.blood` (`classify_recovery`),
`operator_reconciliation.blood` (date/SHA-256/raw-field helpers),
`messages.blood` (`is_settled`, `turn_start_cursor`, `to_millis`),
`usage.blood` (`iso_date`), `workspace_profile.blood`
(`encode_uri_component`) and `slack_forms.blood` (`js_number_to_string`);
TypeScript keeps storage/DO reads and writes, locks, settings/control HTTP I/O,
runtime quiescence orchestration, WebCrypto SHA-256 digests, error catches and
`Response` construction.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 2000 iterations,
microseconds per call):

| Operation | Blood via wasm |
| --- | ---: |
| `reconciliationStaticResponse` | 1.767 us |
| `reconciliationLiveGate` | 2.520 us |
| `reconciliationBuildGate` | 4.923 us |
| `reconciliationAuthorityGate` | 24.853 us |
| `reconciliationReviewGate` | 20.502 us |
| `reconciliationObservedActual` (observed) | 9.698 us |
| `reconciliationObservedActual` (unknown) | 5.574 us |
| `reconciliationDraftBase` | 30.364 us |
| `reconciliationDraftBody` | 14.697 us |
| `reconciliationSameReview` | 14.062 us |
| `reconciliationApplyEntry` | 0.781 us |
| `reconciliationApplyExistingGate` | 17.825 us |
| `reconciliationRetirementGate` | 7.175 us |
| `reconciliationApplyAckPlan` | 19.628 us |
| `reconciliationClearPlan` | 19.505 us |
| `reconciliationClearReply` | 11.569 us |

All reconciliation decisions stay below 0.031 ms per call; these are low-frequency
operator paths.

### Wave added on 2026-12-25 (conversation image-selection decisions)

A 72-scenario differential run compared the archived `git archive HEAD`
`src/conversation/images.ts` with the Blood-backed wrapper in the same Bun
process using mocked Durable Object storage, runtime image binding,
container images/start/snapshot, env/key/startup callbacks and count seams.
Returned values and thrown errors, storage operations (`get`/`list`/`put`/
`delete` order and values), runtime binds, start options and persisted state
matched exactly across container instance profiles (`undefined`, `""`,
`custom-1cpu-2gib`, `custom-1cpu-3gib`, `standard-1`, `standard-2`,
unsupported/null), image settings projection, canary trim/key matching and
runtime evented selection, start image/error precedence, start option plan
field order and startup-env inclusion, snapshot skip and broker-resume gates,
fresh-routing and canary flows over empty/held/history/epoch/legacy/tombstone/
workspace-lifecycle/benign-Slack/pending-repository/turn states, prepare and
load binding plans, and snapshot clear/capture outcomes. The only differences
were pure `env()`/`key()` accessor call counts (the original reads them lazily;
the Blood-backed wrapper reads them eagerly while storage and runtime effect
order stays exact).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 2,000 iterations,
microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `imagesContainerInstance` | 0.263 us | `imagesInstanceProfile` | 1.373 us |
| `imagesSettings` | 2.116 us | `imagesCanary` | 1.080 us |
| `imagesStartGate` | 1.884 us | `imagesStartPlan` | 1.227 us |
| `imagesSnapshotGate` | 1.055 us | `imagesSnapshotResume` | 1.752 us |
| `imagesBrokerTurn` | 1.248 us | `imagesPrepareStored` | 0.894 us |
| `imagesPrepareSelect` | 0.859 us | `imagesPrepareFreshResult` | 0.557 us |
| `imagesFreshContainer` | 0.569 us | `imagesFreshEntryDecision(profile)` | 4.022 us |
| `imagesFreshEntryDecision(epoch)` | 1.269 us | `imagesFreshFetchedDecision(legacy)` | 2.072 us |
| `imagesFreshState(idle)` | 1.515 us | `imagesCanaryEntryDecision(profile)` | 2.975 us |
| `imagesCanaryFetchedDecision(legacy)` | 1.856 us | `imagesCanaryState(admitting)` | 4.345 us |
| `imagesLoadVariant(evented)` | 0.808 us | `imagesSnapshotClear` | 1.013 us |
| `imagesSnapshotCapture` | 1.020 us | | |

Same-process TypeScript-to-Blood wrapper comparison (warmed; original TS from
`git archive HEAD`, in-memory storage/runtime/container seams):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `startOptions(base)` | 0.620 us | 4.114 us | 6.64x |
| `startOptions(evented)` | 0.504 us | 3.068 us | 6.09x |
| `snapshotHandle(base)` | 1.612 us | 3.223 us | 2.00x |
| `prepareContainerImageVariant(fresh)` | 1.817 us | 8.226 us | 4.53x |
| `loadContainerImageVariant(evented)` | 0.844 us | 1.873 us | 2.22x |
| `clearSnapshot(present)` | 0.665 us | 2.499 us | 3.76x |

Container image selection is a low-frequency cold-start/canary path: every pure
decision stays under 4.4 us and wrapper paths stay 2.0–6.6x original (absolute
1.9–8.2 us) because `startOptions` crosses several small Blood decisions.
Container profiles, settings projection, canary/fresh routing, start image and
option plans, fresh/canary storage-entry and state validation, snapshot/broker/
resume gates, prepare/load variant plans and snapshot clear/capture projections
now live in `images.blood`; `src/conversation/images.ts` retains storage/DO
reads and writes, runtime image binding and container start/snapshot calls,
telemetry/clock emission, error throws and orchestration. Reused instead of
duplicating: `is_fresh_turn_state` (`turns.blood`), `is_lifecycle_metadata`
(`workspace_profile.blood`), `workspace_repository_parse_binding_cursor`
(`workspace_repository.blood`), `is_fresh_legacy_alarm_migration_cursor`
(`job_state.blood`), `parse_conversation_key_text`/`agent_key_prefix_text`
(`tenancy.blood`), `valid_date_text` (`operator_reconciliation.blood`) and
`utf16_length`/`json_truthy`/`trim_js` (`abi.blood`).
