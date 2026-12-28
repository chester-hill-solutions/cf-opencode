# Workspace review, publication, checks and access

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](turns.md) · [Next](ingress.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 2249–2606.
Results and references to “current” apply to the revisions described below.

- [workspace review decisions](#wave-added-on-2026-12-24-workspace-review-decisions)
- [workspace publish decisions](#wave-added-on-2026-12-24-workspace-publish-decisions)
- [workspace check dispatcher decisions](#wave-added-on-2026-12-24-workspace-check-dispatcher-decisions)
- [workspace file-tool decisions](#wave-added-on-2026-12-24-workspace-file-tool-decisions)
- [workspace-check decisions](#wave-added-on-2026-12-24-workspace-check-decisions)
- [workspace-access decisions](#wave-added-on-2026-12-24-workspace-access-decisions)

## Migration notes

### Wave added on 2026-12-24 (workspace review decisions)

A 131-scenario differential run compared the archived HEAD
`src/conversation/workspace-review.ts` (`git show HEAD:...`) with the Blood-backed wrapper in the same
Bun process using mocked store/checks/dispatcher/storage seams: entry paths,
check/GitHub-CI/restore routing, public review with checks, setup reports,
GitHub CI authority and restore availability, binding-changed and unavailability
responses, patch/changes selections and export error mapping, summary selection/
order/head/state fences, restore body validation, blocked/busy/cold/successful/
failing restore plans and admission traces, Slack review projection/fencing,
server-retained check fencing and check-status enrichment. Response status,
headers and JSON/text/binary bodies and ordered seam calls matched exactly.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5,000 iterations,
microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `checkPath` | 0.769 us | `route` | 0.723 us |
| `requestPlan` | 0.975 us | `comparison` | 2.580 us |
| `result` | 21.108 us | `check` | 23.132 us |
| `repository` | 6.508 us | `revisionSelection` | 2.272 us |
| `summarySelection` | 2.833 us | `binding` | 9.001 us |
| `bindingEqual` | 14.563 us | `bindingMatches` | 13.736 us |
| `rawMatches` | 4.855 us | `hasCheckpoint` | 0.677 us |
| `filterIntents` | 17.538 us | `setupReports` | 14.231 us |
| `githubCIAuthority` | 0.476 us | `revisionResponse` | 1.244 us |
| `revisionError` | 0.959 us | `summaryOrder` | 2.626 us |
| `summaryResponse` | 1.150 us | `restoreBindingID` | 1.273 us |
| `restoreBlocked` | 0.792 us | `restorePlan` | 0.842 us |
| `availability` | 1.219 us | `checksTarget` | 11.426 us |
| `checksStatus` | 1.031 us | `matchesHead` | 1.588 us |
| `errorPlan` | 0.966 us | `refusalPlan` | 0.975 us |
| `methodPlan` | 0.795 us | `publicError` | 0.967 us |
| `selectedBinding` | 9.561 us | `slackPlan` | 8.843 us |
| `revisionCopy` | 0.993 us | `patchExportError` | 0.942 us |
| `summaryError` | 0.829 us | `restoreBindingGate` | 6.011 us |
| `restoreGate` | 0.673 us | `restoreCheckpoint` | 0.672 us |
| `slackError` | 0.497 us | `checksStatusFailure` | 0.518 us |

Every pure workspace-review decision now lives in `workspace_review.blood`;
`src/conversation/workspace-review.ts` retains store/checks/dispatcher/storage
I/O, `URLSearchParams` extraction, Response/Blob assembly, clocks and hashing
through imported modules, error-class throw mapping, and ordered orchestration.

### Wave added on 2026-12-24 (workspace publish decisions)

A 68-scenario differential run compared the archived HEAD
`src/conversation/workspace-publish.ts` (`git show HEAD:...`) with the Blood-backed wrapper in the same
Bun process using mocked state/storage/GitHub/runtime seams: status projections
for unbound/warm/blocked/pending/completed/stale/legacy bindings, binding-changed
responses, method and malformed-body refusals, happy publish and reviewed
selection, completed and legacy replays, altered-input conflicts, busy/unbound/
credential refusals, stale binding/remote/nothing-to-publish gates, control-push
404/405/409/restore-unavailable/unknown classification, lost push and draft
recovery, independent branch movement, evidence delivery/retry/fallback/no-token/
historical revision retention, journal and review projections, retained-metadata
validation and ready-runtime dispatch. Response status, headers, JSON/text bodies,
stored journal/evidence snapshots and ordered seam calls matched exactly.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5,000 iterations,
microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `requestPlan` | 1.395 us | `errorPlan` | 2.870 us |
| `statusReply` | 8.986 us | `publicationReply` | 7.217 us |
| `retainedMetadata` | 14.731 us | `binding` | 7.118 us |
| `sameBinding` | 6.678 us | `bindingEqual` | 4.471 us |
| `publicationAccess` | 1.253 us | `selectionPlan` | 3.813 us |
| `reviewProjection` | 27.075 us | `evidenceRecords` | 21.259 us |
| `evidenceBindingMatches` | 4.348 us | `evidenceSummary` | 10.184 us |
| `evidenceSelection` | 11.675 us | `evidenceRecordMatch` | 9.381 us |
| `evidenceCheck` | 4.625 us | `composeEvidence` | 26.581 us |
| `evidenceAttempt` | 6.583 us | `evidenceDelivery` | 8.107 us |
| `evidenceSave` | 12.232 us | `publishPlan` | 12.677 us |
| `journalRecord` | 12.257 us | `startPlan` | 6.933 us |
| `startRemotePlan` | 5.928 us | `resumePlan` | 11.054 us |
| `matchesRequest` | 5.997 us | `reconcilePlan` | 6.029 us |
| `entryStage` | 6.620 us | `controlPush` | 1.591 us |
| `pushResultPlan` | 7.037 us | `confirmGate` | 1.503 us |
| `pullRequest` | 6.373 us | `receipt` | 7.548 us |
| `journalReceipt` | 9.271 us |  |  |

### Wave added on 2026-12-24 (workspace check dispatcher decisions)

A 26-scenario differential run compared the archived HEAD
`src/conversation/workspace-check-dispatcher.ts` (`git show HEAD:...`) with
the Blood-backed wrapper in the same Bun process using deterministic clock/UUID
and mocked storage/checks/R2/checkpoint/usage/notify seams: request ID format,
queue/export/replay/conflict/bound-base paths, turn binding/command/denial
authorization, claim idempotency/candidate order/revoked-grant skip/collector and
image gates, complete/replay/log/machine/encryption/existing-log/bucket-error
paths, measured and legacy unpinned usage samples, reconcile idempotency and
refusals, pending/source/method/route/malformed errors, notify future/due/failure
outcomes and fallback routes. Response status, headers and bodies, stored rows,
usage samples and ordered seam calls matched exactly.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5,000 iterations,
microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `checkNotification` | 18.518 us | `machineUsagePinMatches` | 43.740 us |
| `receiptUsageSample` | 30.101 us | `unresolved` | 13.501 us |
| `matchesExportedRequest` | 12.136 us | `verifyPriorExecution` | 22.968 us |
| `receiptMatchesIntent` | 25.913 us | `receiptWithinAttempt` | 22.613 us |
| `receiptOutcomeAllowed` | 22.491 us | `completionReceiptMatches` | 29.945 us |
| `requestId` | 1.947 us | `reconcileBodyValid` | 2.306 us |
| `route` | 3.046 us | `statusText` | 55.362 us |
| `pendingIndices` | 50.710 us | `pendingItem` | 30.476 us |
| `queueReply` | 4.304 us | `queueSourcePlan` | 18.659 us |
| `turnAllowedGate` | 12.770 us | `completionState` | 32.886 us |
| `completionAttemptGate` | 30.037 us | `receiptGate` | 29.443 us |
| `notifyNextAttempt` | 44.461 us | `notifyMessage` | 35.193 us |
| `notifyDeliveryPlan` | 31.115 us | `claimedRow` | 11.573 us |
| `completedRow` | 31.143 us | `reconciledRow` | 23.810 us |

Every pure workspace-check dispatcher decision now lives in
`workspace_check_dispatcher.blood`, reusing `workspace_check.blood`,
`workspace_check_dispatch.blood`, `workspace_offline_setup_report.blood` and
`workspace_project_setup_report.blood`; `src/conversation/workspace-check-dispatcher.ts`
retains storage/DO and R2/checkpoint I/O, Request/Response assembly, timers,
clocks, SHA-256 hashing, error-class throw mapping and ordered orchestration.

### Wave added on 2026-12-24 (workspace file-tool decisions)

A 52-scenario differential run compared the archived HEAD
`src/conversation/workspace-file-tools.ts` (`git show HEAD:...`) with the Blood-backed wrapper in the same
Bun process using mocked workspace/ledger seams: names, plugin gate and grant validation,
registration descriptors and schemas, read/head/edit/observe input validation and error
precedence, workspace response unwrapping, BOM/CRLF decoding, wrong/malformed/invalid-UTF-8 read
responses, HTTP refusals, committed/queued/inspect/conflict/unknown edit replay flows, optional
executable request payloads, operation-id callback refusals, grant snapshots and persisted intent
replay. Tool result content, errors, ledger transaction reads/writes and stored intents, and
ordered workspace/operation-id calls matched exactly.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed; 5,000 iterations, or 2,000 for the
larger registration/read-result/edit-input calls; median of 3 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `names` | 0.314 us | `pluginGate` | 0.897 us |
| `grantedPaths` | 1.665 us | `boundedId` | 0.920 us |
| `checkedRevision` | 1.058 us | `readInput` | 1.407 us |
| `readResult` | 4.248 us | `headInput` | 0.560 us |
| `headResult` | 1.507 us | `editInput` | 3.659 us |
| `canonicalEditInput` | 1.670 us | `editRequest` | 2.410 us |
| `proposedIntent` | 1.852 us | `claimPlan` | 2.876 us |
| `savePlan` | 6.295 us | `editHandleKey` | 1.014 us |
| `ledgerMaterial` | 1.012 us | `sameIntent` | 3.900 us |
| `validateResult` | 4.835 us | `editResponse` | 4.799 us |
| `inspectPlan` | 2.514 us | `inspectResult` | 4.986 us |
| `unknownResult` | 3.471 us | `resultTerminal` | 1.194 us |
| `observeInput` | 0.913 us | `receiptKey` | 0.698 us |
| `receiptIntent` | 2.677 us | `postFailure` | 0.755 us |
| `observedResponse` | 1.258 us | `registrationPlan` | 10.752 us |
| `dispatched` | 2.434 us |  |  |

`dispatchedWorkspaceOperation` measured 0.020 us in the archived TypeScript versus 2.435 us via
wasm (121.7x, still 2.4 us absolute). Every pure workspace-file-tool decision now lives in
`workspace_file_tools.blood`; the TS wrapper retains Request/Response and workspace fetch, ledger
transactions, SHA-256/random UUIDs, timeouts, error-class throw mapping and orchestration.
`workspace_file_limits.blood` gained `checked_edit_text_value` so decoded-text size and raw JSON
surrogate-escape checks reuse the existing edit limits and refusal codes. `src/blood/runtime.ts`
now re-exports the composed `BloodExports` interface from new `src/blood/wasm-exports.ts`, keeping
both focused files under the 800-line ratchet while preserving every export.

### Wave added on 2026-12-24 (workspace-check decisions)

A 53-scenario differential run compared the archived `git archive HEAD`
`src/conversation/workspace-checks.ts` with the Blood-backed wrapper in the
same Bun process with mocked Durable Object storage/list/get/transaction, state
store, R2 bucket, container control responses and embedded source heads.
Returned values, `Response` status/headers/bodies, thrown error names/messages/
status/codes, storage/control call traces and `store.get` counts matched
exactly across turn-owner matching and mutations, list caps/wrong-key/invalid
rows, get missing/valid/invalid/mismatched intents, turn-owner lookup and
assert-owner gates, legacy/embedded freshness current/stale/unknown, binding
match checks, current-head warm/cold/busy, route/method/create/get/freshness/
source/error responses, review patch/changes ok/refused/unavailable/cold
branches, and `readWorkspaceCheckBytes` null/oversize/timeout/data paths.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 2,000 iterations,
microseconds per call):

| Operation | Blood via wasm |
| --- | ---: |
| `workspaceChecksConstants` | 1.363 us |
| `workspaceChecksKeys` | 1.439 us |
| `workspaceChecksTurnOwnerMatches` | 17.073 us |
| `workspaceChecksParseOwner` | 3.164 us |
| `workspaceChecksOwnerLookupGate` | 0.799 us |
| `workspaceChecksBindingDecision` | 9.409 us |
| `workspaceChecksAssertBinding` | 5.753 us |
| `workspaceChecksBindingConflict` | 9.298 us |
| `workspaceChecksPublicRequest` | 6.325 us |
| `workspaceChecksFreshnessStatus` | 16.521 us |
| `workspaceChecksEmbeddedFreshnessStatus` | 16.959 us |
| `workspaceChecksFreshnessBody` | 16.341 us |
| `workspaceChecksReadStart` | 0.768 us |
| `workspaceChecksReadChunk` | 0.784 us |
| `workspaceChecksUploadDescriptor` | 1.364 us |
| `workspaceChecksStoredSourceMetadata` | 2.551 us |
| `workspaceChecksStoredStreamLength` | 1.068 us |
| `workspaceChecksStreamAccept` | 21.283 us |
| `workspaceChecksSourceMetadata` | 3.232 us |
| `workspaceChecksStreamSetupInput` | 3.248 us |
| `workspaceChecksOfflineSourceGate` | 15.039 us |
| `workspaceChecksOfflineSymlinkGate` | 0.668 us |
| `workspaceChecksOfflineResultGate` | 1.329 us |
| `workspaceChecksSourceAvailableGate` | 0.590 us |
| `workspaceChecksHeadSourceGate` | 0.588 us |
| `workspaceChecksRecoverUploadGate` | 2.730 us |
| `workspaceChecksProjectSetupGate` | 2.187 us |
| `workspaceChecksProjectSetupBinding` | 5.319 us |
| `workspaceChecksEmbeddedOwnerGate` | 0.544 us |
| `workspaceChecksReuseGate` | 20.523 us |
| `workspaceChecksOwnerHeadGate` | 17.703 us |
| `workspaceChecksEmbeddedHeadGate` | 6.013 us |
| `workspaceChecksHeadShape` | 1.667 us |
| `workspaceChecksVerifiedSnapshotGate` | 10.884 us |
| `workspaceChecksHeadFence` | 2.283 us |
| `workspaceChecksRequestedIntent` | 11.074 us |
| `workspaceChecksExportUpdate` | 47.414 us |
| `workspaceChecksMatchSourceGate` | 21.240 us |
| `workspaceChecksPersistIntentGate` | 0.899 us |
| `workspaceChecksIntentLimit` | 0.648 us |
| `workspaceChecksListGate` | 0.605 us |
| `workspaceChecksListRow` | 16.885 us |
| `workspaceChecksEligibleBinding` | 5.551 us |
| `workspaceChecksBusyGate` | 1.211 us |
| `workspaceChecksCreateExisting` | 19.417 us |
| `workspaceChecksCreateReply` | 18.564 us |
| `workspaceChecksSnapshotRefusal` | 0.698 us |
| `workspaceChecksCryptoKeyGate` | 0.726 us |
| `workspaceChecksWarmGate` | 0.604 us |
| `workspaceChecksGetAction` | 15.405 us |
| `workspaceChecksSourceRetained` | 15.807 us |
| `workspaceChecksRoute` | 1.414 us |
| `workspaceChecksErrorReply` | 0.842 us |
| `workspaceChecksReviewWarmGate` | 0.784 us |
| `workspaceChecksReviewEvidence` | 0.926 us |
| `workspaceChecksReviewPayload` | 8.467 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed; original TS from
`git archive HEAD`):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `matchesWorkspaceCheckTurnOwner` | 10.207 us | 13.867 us | 1.36x |
| `get` (stored intent) | 19.028 us | 16.925 us | 0.89x |
| `list` (one intent) | 17.236 us | 18.597 us | 1.08x |

Intent, owner and snapshot validation reuse `workspace_check.blood`,
`workspace_repository.blood`, `workspace_check_snapshot.blood` and the
project/offline setup report modules rather than duplicating their rules;
`workspace_checks.blood` owns only the decisions unique to
`workspace-checks.ts`. Storage/R2/DO transactions, encryption/decryption,
crypto keys, SHA-256 hashing, control-port HTTP, streams, timers and
orchestration stay in TypeScript. Absolute wrapper cost stays below 20 us per
call on these paths.

### Wave added on 2026-12-24 (workspace-access decisions)

A 69-scenario differential run compared the archived `git archive HEAD`
`src/conversation/workspace-access.ts` with the Blood-backed wrapper in the same
Bun process with mocked Durable Object storage/transactions, state store,
Settings credential RPC, Slack/wake/client seams, a fixed clock and
deterministic UUID/random-byte/fetch stubs. Returned values, `Response`
status/headers/bodies, thrown error names/messages, storage snapshots and
operation traces, Slack prompt payloads, state patches, wake/withClient/synthetic
calls and fetch calls matched exactly across route/method/auth/scope precedence,
issue/submit/tool validation, catalog/lookup/request-access branches, intake
migrate/link/submit/unknown paths, prompt claim/message/posted projections,
stage prior/fresh/inactive paths, observe early/delivered/resume/waiting/expired/
known-workspace/retry flows, submit denied/unavailable/success/closed paths,
accept/remember/finish-remembering branches, migrate/unconfigured/actor-denied
paths, resume status/prompt/remember text, expire/can-resume/readSaved decisions
and clear. One exactness issue found during the differential was fixed: provider
connections carry an explicit `projection: undefined` property through object
spreads, so stored-record APIs now encode undefined properties with the existing
`__aboiteauUndefined__` marker on input and restore them on output; shared
stored-JSON/bool helpers were extracted into `src/blood/stored-json.ts` for reuse
with the conversation-lease and workspace-sync APIs (no DRY baseline growth).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 2,000 iterations,
microseconds per call):

| Operation | Blood via wasm |
| --- | ---: |
| `workspaceAccessConstants` | 1.588 us |
| `workspaceAccessRoute` | 0.560 us |
| `workspaceAccessToolMethod` | 0.740 us |
| `workspaceAccessToolAuth` | 0.785 us |
| `workspaceAccessIssueInput` | 2.172 us |
| `workspaceAccessSubmitInput` | 2.442 us |
| `workspaceAccessToolInput` | 1.391 us |
| `workspaceAccessScope` | 4.556 us |
| `workspaceAccessToolScope` | 5.690 us |
| `workspaceAccessHasLiveLink` | 5.174 us |
| `workspaceAccessActiveRequest` | 7.141 us |
| `workspaceAccessCatalogReply` | 3.014 us |
| `workspaceAccessErrorReply` | 0.988 us |
| `workspaceAccessLookupResult` | 2.387 us |
| `workspaceAccessSavedStatusAction` | 0.973 us |
| `workspaceAccessWorkspaceSource` | 1.847 us |
| `workspaceAccessRequestAccessPlan` | 4.057 us |
| `workspaceAccessCredentialInput` | 3.003 us |
| `workspaceAccessConnectionsEqual` | 2.980 us |
| `workspaceAccessStageRecord` | 11.466 us |
| `workspaceAccessStagePriorMatches` | 5.908 us |
| `workspaceAccessPromptClaim` | 9.696 us |
| `workspaceAccessPromptMessage` | 11.092 us |
| `workspaceAccessPromptPosted` | 8.756 us |
| `workspaceAccessIntakeRoute` | 0.869 us |
| `workspaceAccessIssueLinkGate` | 7.293 us |
| `workspaceAccessIssueLinkResult` | 9.884 us |
| `workspaceAccessSubmitGate` | 7.882 us |
| `workspaceAccessSubmitResult` | 0.899 us |
| `workspaceAccessAcceptGate` | 9.819 us |
| `workspaceAccessVerifiedRecord` | 10.773 us |
| `workspaceAccessFinishRememberGate` | 12.959 us |
| `workspaceAccessMigrateVerified` | 0.613 us |
| `workspaceAccessMigrateRemembered` | 0.587 us |
| `workspaceAccessRememberReply` | 0.761 us |
| `workspaceAccessObserveEntry` | 2.308 us |
| `workspaceAccessObserveStart` | 6.088 us |
| `workspaceAccessObservePlan` | 6.738 us |
| `workspaceAccessContinueGate` | 3.541 us |
| `workspaceAccessExpireDecision` | 12.073 us |
| `workspaceAccessResumeNeedsPatch` | 1.676 us |
| `workspaceAccessResumePatch` | 1.532 us |
| `workspaceAccessVerifiedPrompt` | 3.843 us |
| `workspaceAccessUnavailableVerifiedText` | 0.482 us |
| `workspaceAccessResumeStatusText` | 1.450 us |
| `workspaceAccessResumeRememberGate` | 0.896 us |
| `workspaceAccessCanResume` | 6.909 us |
| `workspaceAccessSyntheticPayload` | 3.331 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed; original TS from
`git archive HEAD`):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `expire` (mock storage) | 3.048 us | 12.807 us | 4.20x |
| `observe` early return | 0.253 us | 2.089 us | 8.26x |
| `route` (intake path) | 0.786 us | 2.473 us | 3.15x |

These are low-frequency control and early-exit paths; absolute wrapper cost stays
under 13 us per call. Full observe/submit flows cross several ordered decisions;
the differential confirmed the same storage, Slack and synthetic-effect sequence.
Input/record validation reuses `turns.blood`, `control_auth.blood` and
`slack_forms.blood` rather than duplicating those rules; storage/DO transactions,
vault and Settings credential RPC, Slack/workspace HTTP, SHA-256 hashing,
UUID/capability generation, clocks (`Date.now`), logging/throw mapping, `Response`
construction and orchestration stay in TypeScript.
