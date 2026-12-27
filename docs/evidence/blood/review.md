# Repository routes, GitHub review and execution checks

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](ingress.md) · [Next](runtime.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 3044–3628.
Results and references to “current” apply to the revisions described below.

- [workspace source-checkpoint decisions](#wave-added-on-2026-12-25-workspace-source-checkpoint-decisions)
- [workspace repository-route decisions](#wave-added-on-2026-12-25-workspace-repository-route-decisions)
- [GitHub review journal decisions](#wave-added-on-2026-12-25-github-review-journal-decisions)
- [GitHub review automation decisions](#wave-added-on-2026-12-25-github-review-automation-decisions)
- [startup-context decisions](#wave-added-on-2026-12-25-startup-context-decisions)
- [workspace-check registration decisions](#wave-added-on-2026-12-25-workspace-check-registration-decisions)
- [workspace preflight route decisions](#wave-added-on-2026-12-25-workspace-preflight-route-decisions)
- [provider-repair decisions](#wave-added-on-2026-12-25-provider-repair-decisions)
- [turn-execution decisions](#wave-added-on-2026-12-25-turn-execution-decisions)
- [native-check registration decisions](#wave-added-on-2026-12-25-native-check-registration-decisions)
- [OpenCode native-check tool decisions](#wave-added-on-2026-12-25-opencode-native-check-tool-decisions)

## Migration notes

### Wave added on 2026-12-25 (workspace source-checkpoint decisions)

A 514-check differential run compared the archived `git archive HEAD`
`src/workspace-source-checkpoint.ts` (only its `./workspace-patch` value import
replaced with the same literal patch limits) with the Blood-backed wrapper in the
same Bun process. JSON-serialized output, deep equality and thrown error
names/messages matched exactly (0 diffs) across every exported constant and
function: legacy bare-reason compatibility, bounded restore-failure record
parsing/validation and key order, case-insensitive 40/64-hex commit checks,
short-commit display, failure detail precedence (HTTP/status/cause label and
`head_mismatch` expected/actual/equal-prefix behavior), message/display field and
optional-key order, restore-result proof validation (status/reason gates, counts
safe-integer bounds, stray-field rejection, base/head/code checks and exact error),
checkpoint-failure label maps with explicit undefined preservation, SHA-256
parity and out-of-contract lexical non-object failure values. Two differences
found during the differential were fixed: own undefined detail keys are preserved
with the shared explicit undefined marker, and truthy string/array failure values
keep the original String/Array.prototype `at` result in the TypeScript wrapper.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5,000 iterations,
median of 5 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `workspaceSourceCheckpointConstants` | 7.536 us | `isSourceRestoreFailure` | 0.214 us |
| `isSourceCheckpointError` | 0.276 us | `sourceCheckpointErrorLabel` | 0.470 us |
| `workspaceSourceCheckpointFailureRecord` | 2.803 us | `parseSourceRestoreFailure` | 2.765 us |
| `shortCommit` | 0.476 us | `sourceRestoreFailureDetail` | 1.709 us |
| `sourceRestoreFailureMessage` | 2.312 us | `sourceRestoreFailureDisplay` | 3.290 us |
| `parseSourceRestore` | 3.384 us | `checkpointFailureDisplay` | 1.530 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed; original TS from
`git archive HEAD`, interleaved median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `isSourceRestoreFailure` | 0.012 us | 0.230 us | 19.27x |
| `isSourceCheckpointError` | 0.007 us | 0.256 us | 38.47x |
| `sourceCheckpointErrorLabel` | 0.009 us | 0.491 us | 57.48x |
| `sourceRestoreFailureRecord` | 0.060 us | 2.456 us | 40.93x |
| `parseSourceRestoreFailure` | 0.233 us | 2.478 us | 10.66x |
| `shortCommit` | 0.051 us | 0.816 us | 15.85x |
| `sourceRestoreFailureDetail` | 0.107 us | 1.738 us | 16.30x |
| `sourceRestoreFailureMessage` | 0.311 us | 2.373 us | 7.63x |
| `sourceRestoreFailureDisplay` | 0.503 us | 3.074 us | 6.11x |
| `parseSourceRestore` | 0.291 us | 3.289 us | 11.32x |
| `checkpointFailureDisplay` | 0.015 us | 1.346 us | 87.55x |

Restore-failure record validation/legacy parsing, label tables, short-commit/
detail/message/display projection, restore-result proof validation and
checkpoint-failure display now run in `workspace_source_checkpoint.blood`;
`sourceCheckpointSHA256` (WebCrypto), `Date.now` defaults, `Error` throw mapping
and the non-object `checkpointFailureDisplay` prototype edge stay in TypeScript.
Patch limits reuse `workspace_patch.blood`, JS number formatting reuses
`slack_forms.blood` and JSON helpers reuse `abi.blood` instead of duplicating
them.

### Wave added on 2026-12-25 (workspace repository-route decisions)

A 39-scenario differential run compared the archived `git archive HEAD`
`src/conversation/workspace-repository-route.ts` (imports rewritten to this
checkout's modules) with the Blood-backed wrapper in the same Bun process using
mocked store, storage, settings, lock, exclusive and runtime-busy seams.
HTTP status, `allow`/`cache-control`/`content-type` headers, parsed JSON body and
the ordered effect log (`get`, `list`, `settings`, `busy`, `exclusive`,
`select`) matched exactly (0 diffs) across GET absent/pending/bound/malformed/
null/throwing states; GET/PUT/POST/DELETE methods; invalid JSON and malformed
selection bodies; pinned-start refusal before locking; settings defaults,
throws and body overrides; stored-binding defaults, conflict and malformed
retained state; fresh busy shortcuts, unrelated keys, every allowed metadata
kind (owner marker, lifecycle profile, publication, epoch, legacy alarm and
benign tombstones), bad tombstone history/rows, no-snapshot cases; selection
results selected/existing/conflict/busy/missing binding; null stored current
state; and missing settings fields.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, microseconds per
call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `workspaceRepositoryRoute` (method plan) | 0.851 us | `workspaceRepositoryPutPreflight` | 1.865 us |
| `workspaceRepositoryDefaultsPlan` | 5.762 us | `workspaceRepositorySelectionPlan` | 2.776 us |
| `workspaceRepositoryGetReply` | 7.078 us | `workspaceRepositoryStorageMetadataAllowed` | 0.533 us |
| `workspaceRepositoryStorageNeedsSnapshot` | 2.745 us | `workspaceRepositoryHasUnrelatedStorage` | 6.246 us |
| `workspaceRepositoryResultReply` | 3.696 us | | |

Route/method dispatch, selection-body and pinned-start preflight, stored/settings
default plans, canonical selection merging/validation, storage metadata
allowlisting, tombstone-key and snapshot planning, benign-control history and
tombstone-row validation, unrelated-storage fences, the busy/unrelated fresh
gate and exact conflict/GET/PUT/result/unavailable/invalid-selection reply
plans now run in `workspace_repository_route.blood`. `Request.json` parsing,
`Response` and header construction, store/storage reads and lock/exclusive/busy
orchestration, `crypto.randomUUID`, settings calls and thrown-error catch
mapping stay in TypeScript. Reused instead of duplicating: `workspace_repository.blood`
binding/selection parsing and JSON builders, `workspace_profile.blood`
lifecycle metadata, `workspace_publish.blood` retained-publication metadata,
`session_owner.blood` owner-marker validation, `job_state.blood` legacy-alarm
validation, `abi.blood` value helpers, and the existing `images.blood`
benign-command/history helpers (exposed publicly rather than copied). The route
is an opt-in binding path, so every pure decision stays under 7.1 us with
storage/list effects preserving the original read order.
`src/conversation/webhook-settings.ts` is now ported in the following wave.

### Wave added on 2026-12-25 (GitHub review journal decisions)

A 67-scenario differential run compared the archived `git archive HEAD`
`src/conversation/github-review-journal.ts` (imports rewritten to this
checkout's modules) with the Blood-backed wrapper in the same Bun process using
mocked storage transactions, store begin/transition/append seams, schedule and
deterministic clock/UUID sequences. Returned values, thrown error names/messages,
storage reads/writes (including persisted journal state), store effect order and
scheduled wake times matched exactly (0 diffs) across missing/default journals,
scope and rule-ownership mismatches, save revision strictness, wake/head/
resolution gates, every enqueue branch (occurrence dedupe, falsy occurrence,
paused precedence, wrong reviewer/draft/closed/missing-labels skips, duplicate
recent skip no-write, queue caps 24/25/26, queue success with existing pending,
unconfirmed schedule suppression), skip receipt dedupe and 80-entry truncation,
queue plan field order/turn spread/occurrence key/signal, update ownership errors
and ordered patch/receipt merge (undefined reservation clearing, forged turnID
preservation, running vs non-running transitions, extra pending retention),
finish ownership no-op and completed/skipped/blocked/unconfirmed mapping, reason
truthiness retention, report append and pending shift, and retire unresolved
gates, missing/falsy rule no-op, rule revision increment, reverse recent prepends
and ordered cancellation descriptors.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 2000 iterations,
median of 5 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `githubReviewJournalConstants` | 1.255 us | `githubReviewJournalDefault` | 0.607 us |
| `githubReviewJournalSameScope` | 2.512 us | `githubReviewJournalRuleOwnsDelivery` | 9.649 us |
| `githubReviewJournalNextWakeNeeded` | 12.656 us | `githubReviewJournalHasUnresolved` | 13.951 us |
| `githubReviewJournalHead` | 23.599 us | `githubReviewJournalSeedReceipt` | 12.443 us |
| `githubReviewJournalSavePlan` | 15.587 us | `githubReviewJournalEnqueueDecision` | 11.683 us |
| `githubReviewJournalRecordSkipPlan` | 8.785 us | `githubReviewJournalQueuePlan` | 53.397 us |
| `githubReviewJournalUpdatePlan` | 65.488 us | `githubReviewJournalFinishPlan` | 38.738 us |
| `githubReviewJournalRetirePlan` | 37.029 us | | |

Every journal decision stays below 0.066 ms per call with a populated pending
entry/receipt payload; review automation is a low-frequency opt-in path. Journal
constants/defaults, scope equality, rule ownership, receipt seeding, save/
enqueue/skip/queue/update/finish/retire plans, head and unresolved/wake gates and
the exact ownership error now live in `github_review_journal.blood`. TypeScript
retains storage/DO transactions and reads/writes, UUIDs, `turnDigest` SHA-256,
clocks (`Date.now`), store begin/transition/append effects, scheduling, error
class/throw mapping and orchestration. Reused instead of duplicating:
`match_review` (`github_review_trigger.blood`), JS number formatting
(`slack_forms.blood`), JSON/UTF helpers (`abi.blood`) and `new_turn` through
the existing TS `newTurn` wrapper (`turns.blood`); the module adds no top-level
wasm initialization.

### Wave added on 2026-12-25 (GitHub review automation decisions)

A 97-scenario differential run compared the archived `git archive HEAD`
`src/conversation/github-review-automation.ts` with the Blood-backed wrapper in
the same Bun process using mocked storage transactions, store get/beginTurn/
transitionTurn/appendEvent, lock, scope/key/schedule seams, settings fetch,
GitHub fetch and deterministic clock/UUID sequences. HTTP status, selected
headers (`allow`, `cache-control`, `content-type`), parsed JSON body or text,
storage reads/writes (including persisted journal snapshots and field order) and
the ordered effect log matched exactly (0 diffs) across all 13 method/path
predicate combinations; route method/path/not-found precedence; GET read
projections (default journal, empty rule, pending receipts, unconfirmed null/
entry, missing receipt markers); connection rule/key/scope/binding/master/
secret/invalid-rule-ID gates including scope-before-master precedence and
success body field order; 19 invalid rule bodies (malformed JSON, shape, strict
unknown fields, reviewer/kind/ID bounds, branch whitespace/Cc/UTF-16 limits,
label array/count/trim limits, revision/positive-safe-int, UUID sentinels/
version/variant, enabled and task trim/UTF-16/UTF-8 byte bounds); 22 save
scenarios (enabled provider/master/config gates, disabled scope/binding/
journal/repository lookup success/failure/wrong-name, revision mismatch,
existing same/different scope, repositoryID zero, UUID generation fallback,
lock scope change, saved vs conflict response and persistence); and delivery
method/scope/rule-owner/enqueue paths. One out-of-contract difference is kept
deliberately: a corrupt stored journal with a missing/non-array `pending` field
projects an empty list instead of throwing a TypeError; valid journal records
always carry arrays.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 10,000 iterations,
median of 5 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `githubReviewAutomationConstants` | 1.891 us | `githubReviewAutomationIsRead` | 0.677 us |
| `githubReviewAutomationIsPath` | 0.518 us | `githubReviewAutomationRoute` | 1.704 us |
| `githubReviewAutomationErrorPlan` | 1.025 us | `githubReviewAutomationParseRuleInput` | 5.806 us |
| `githubReviewAutomationReadView` | 11.476 us | `githubReviewAutomationAvailableCredentials` | 0.676 us |
| `githubReviewAutomationAvailableConfig` | 0.748 us | `githubReviewAutomationConnectionPrecheck` | 2.792 us |
| `githubReviewAutomationConnectionGate` | 4.727 us | `githubReviewAutomationConnectionSecretGate` | 0.497 us |
| `githubReviewAutomationConnectionReply` | 1.235 us | `githubReviewAutomationRevisionMatches` | 2.679 us |
| `githubReviewAutomationRuleBasis` | 5.107 us | `githubReviewAutomationRepositoryGate` | 0.539 us |
| `githubReviewAutomationBuildRule` | 8.592 us | `githubReviewAutomationSaveOutcome` | 0.520 us |
| `githubReviewAutomationDeliveryStatus` | 0.630 us | | |

Every automation decision stays below 0.012 ms per call; review automation is a
low-frequency opt-in path. Rule-input validation/normalisation (trimming,
UTF-16/UTF-8 bounds, branch whitespace/Cc, reviewer/label/revision/UUID rules,
strict field order), path/read predicates, route/method precedence, read
projection, availability/connection gates and success body, revision match,
rule basis, repository gate, rule-settings assembly, save outcome and delivery
status now live in `github_review_automation.blood`. TypeScript retains
storage/DO reads/writes, GitHub/provider network I/O and bounded body reading,
WebCrypto webhook-secret derivation, UUIDs, clocks, Response/header
construction, error throwing and orchestration. Reused instead of duplicating:
`github_review_journal.blood` (`same_scope`), `automations.blood`
(`review_scope_ready`, `review_binding_matches`, `verify_binding`),
`branch_grant.blood` (`branch_uuid_text`), `agent_policy.blood`
(`ap_has_control_char`), `conversation_admissions.blood` ordered
object/strict-equality helpers, `provider_catalog_cache.blood` integer JSON
numbers and `abi.blood` JSON/UTF helpers. The module adds no top-level wasm
initialization.

### Wave added on 2026-12-25 (startup-context decisions)

A 4,389-scenario differential run compared the archived `git archive HEAD`
`src/conversation/startup-context.ts` (imports rewritten to this checkout's
modules) with the Blood-backed wrapper in the same Bun process across queued
ownership variants (absent/null/false/empty/array automation and webhookOwner
present/null/false/undefined), 13 settings variants (operator/owner bounds,
Internet modes on/filtered/off, invalid policies, budget boundaries and
workspace repo binding), 7 conversation keys (branch, ordinary, broker,
malformed and unscoped) and 24 state variants (session/reservation dispatch
gates, checkpoint pending/manifest/key precedence, first matching turn strict
restored boolean, workspace repository status nullish/truthy/empty/zero,
baseline truthiness, watched/unchanged network gates), each with matching and
mismatched metadata calls. Serialized observations, metadata objects including
field order and thrown refusal error text matched exactly (0 diffs); post-throw
observation reset, reset-to-undispatched, undefined key and no-observe metadata
matched too.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, median of 7
rounds, microseconds per call):

| Operation | Blood via wasm |
| --- | ---: |
| `startupQueuedSource` | 0.937 us |
| `startupObserve` | 9.488 us |
| `startupMetadata` (match) | 4.796 us |
| `startupMetadata` (miss) | 2.885 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `queuedSource(webhook)` | 0.005 us | 0.960 us | 174.79x |
| `observe(branch,off)` | 4.802 us | 9.434 us | 1.96x |
| `metadata(match)` | 0.077 us | 4.798 us | 62.44x |
| `metadata(miss)` | 0.032 us | 2.751 us | 87.13x |

Startup source selection, observation gating, turn-fact projection (repository/
checkpoint/restored-baseline/network/budget/timeout), network policy precedence
with invalid-policy refusal, and metadata assembly with session/operation match
and spread ordering now run in `startup_context.blood`. TypeScript keeps the
latest observation slot, extracts only the read settings/state fields, maps the
invalid-policy refusal to `Error` and orchestrates the synchronous portal; the
wrapper keeps the public types, function and class signatures. Reused instead
of duplicating: `parse_conversation_key_text`/`agent_key_prefix_text`
(`tenancy.blood`), `is_branch_conversation_text` (`conversation_key.blood`),
`broker_turn_key` exposed from `images.blood` (shared with its broker-resume
gate), `internet_policies_from_settings_value` exposed from
`internet_policy.blood` (shared with its settings ABI), `TURN_TIMEOUT_MS`
(`lifecycle.blood`), `conversation_admissions.blood` JSON/strict-equality
helpers, `provider_catalog_number_value` and `abi.blood` JSON decoding. The
module adds no top-level wasm initialization.

### Wave added on 2026-12-25 (workspace-check registration decisions)

A 631-scenario differential run compared the archived `git archive HEAD`
`src/conversation/workspace-check-registration.ts` (imports rewritten to this
checkout's modules) with the Blood-backed wrapper in the same Bun process using
mocked settings handles, fetch responses, key functions and ordered effect logs.
Returned values, thrown error names/messages, `getByName` names, fetch URLs,
methods, header key order, JSON body strings, redirects, signal presence and
init key order matched exactly (0 diffs) across GitHub CI settings tenancy
modes/D1 presence/keys (including onboarding and malformed keys, settings
throws/missing handles), offline setup pin config variants (amd64/arm64, missing
or invalid token/image/collector IDs, platform timeout inputs), dispatcher
service descriptors, register success/non-2xx/key-throw/fetch-throw paths, and
Slack notify token skip/post variants, target shapes (channel/replyTs absent,
null or special characters), text escaping, response ok/JSON strictness,
short-circuited non-2xx parsing and JSON parse failures. Two out-of-contract
edges intentionally differ as noted in the diff script: a null Slack target
(old throws TypeError reading `target.channel`; Blood posts with fields absent)
and a successful Slack response whose JSON is null (old throws TypeError reading
`.ok`; Blood returns false); `SlackTarget` is a typed object and Slack API
responses are objects.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 5 rounds, microseconds per call):

| Operation | Blood via wasm |
| --- | ---: |
| `workspaceCheckRegistrationSettingsGate` | 1.234 us |
| `workspaceCheckRegistrationOfflinePin` | 1.742 us |
| `workspaceCheckRegistrationRegisterPlan` | 1.132 us |
| `workspaceCheckRegistrationNotifyPlan` (post) | 3.344 us |
| `workspaceCheckRegistrationNotifyPlan` (skip) | 1.504 us |
| `workspaceCheckRegistrationNotifyResult` | 1.081 us |

GitHub CI settings strict-tenancy scope gating, offline setup pin projection,
registry request and Slack notification plans (including token auth skip, exact
body field order, timeout and redirect) and strict response acknowledgement now
run in `workspace_check_registration.blood`. TypeScript keeps env field reads,
settings/Slack `fetch` I/O, `AbortSignal.timeout`, thrown `Error` mapping and
service closure orchestration. Reused instead of duplicating:
`parse_conversation_key_text`/`tenancy_mode_text` (`tenancy.blood`),
`workspace_check_collector.blood` config projection inputs and `abi.blood`
JSON helpers. The tenancy-boundary allowlist now pins the unchanged
`legacySettings(env)` global-registry call on its own line while request
construction delegates to Blood. The module adds no top-level wasm
initialization.

### Wave added on 2026-12-25 (workspace preflight route decisions)

A 56-scenario differential run compared the archived `git archive HEAD`
`src/conversation/workspace-preflight-route.ts` (imports rewritten to this
checkout's modules) with the Blood-backed wrapper in the same Bun process using
mocked warm/running/token/control/useWarm/feedback ports, fetch response/stream
seams and a captured `AbortSignal.timeout` call. HTTP status, statusText,
headers (including content-length deletion, content-type replacement and
cache-control), body bytes and the ordered effect log matched exactly (0 diffs)
across every non-GET method, warm/control-token gates and short-circuits, token
change between gate and control, valid and blocked reports, feedback overlay
over container values, invalid report/feedback errors, non-report schemaVersion
passthroughs, null/empty/malformed/BOM bodies, non-200 passthroughs, oversized
and errored body streams, fetch/feedback throws and catch-path warm/running
rechecks. The control fetch URL/method/redirect/timeout (10 s) and bounded body
read (256 KiB / 10 s) were captured identically.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, median of 7 rounds,
microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `workspacePreflightRoute` (GET) | 0.674 us | `workspacePreflightRoute` (POST) | 0.771 us |
| `workspacePreflightGate` (proceed) | 0.795 us | `workspacePreflightGate` (not running) | 1.548 us |
| `workspacePreflightControlPlan` | 0.366 us | `workspacePreflightFailure` (unavailable) | 1.261 us |
| `workspacePreflightResponseGate` | 0.694 us | `workspacePreflightFailure` (not running) | 1.590 us |
| `workspacePreflightResponseClassify` (validate) | 5.643 us | `workspacePreflightResponseClassify` (passthrough) | 1.000 us |
| `workspacePreflightResponsePlan` (report) | 19.567 us | `workspacePreflightResponsePlan` (passthrough) | 0.781 us |
| `workspacePreflightResponsePlan` (error) | 10.416 us | | |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| method gate (POST) | 0.735 us | 1.856 us | 2.53x |
| warm/token gate (not running) | 0.736 us | 3.688 us | 5.01x |
| valid report with feedback | 23.063 us | 39.764 us | 1.72x |
| 422 passthrough | 6.387 us | 10.995 us | 1.72x |
| fetch failure (503) | 2.391 us | 7.091 us | 2.97x |

GET-only method dispatch, the warm/control-token gate, the control fetch and
bounded body-read descriptor, response status/body parse gating, schemaVersion
report classification, the conversation feedback overlay with canonical
validation/projection, the header mutation plan and process-failure
not-running/unavailable replies now run in `workspace_preflight_route.blood`.
TypeScript retains `Request`/`Response` construction and header cloning,
`TextDecoder`/`JSON.parse`, body streaming through `readWorkspaceCheckBytes`,
`AbortSignal.timeout`, container control fetch, the feedback capability read,
`Error` throwing and async `useWarm` orchestration. Reused instead of
duplicating: `workspace_preflight.blood` validation/projection exposed as
`workspace_preflight_validate_value`, `conversation_admissions.blood`
`ca_set`/`ca_field_number` ordered-object and number helpers, and `abi.blood`
JSON decoding. The module adds no top-level wasm initialization.

### Wave added on 2026-12-25 (provider-repair decisions)

A 43-scenario differential run compared the archived `git archive HEAD`
`src/conversation/provider-repair.ts` (imports rewritten to this checkout's
modules) with the Blood-backed wrapper in the same Bun process using in-memory
Durable Object storage/transactions, conversation store, an R2 bucket with real
AES-GCM archive encryption/decryption, mocked checkpoints and OpenCode port
responses, a fixed clock and ordered effect logs. HTTP status, `allow` and
`cache-control` headers, body JSON/text, storage records, credential store
contents, selection, port calls, effect logs, bucket metadata/decrypted
plaintext and thrown method outcomes matched exactly (0 diffs) across disabled
404, method 405, GET invalid/absent/preview routes, source/selection/key error
matrices (undefined/non-array/128-cap/duplicate/no-match/non-record/invalid
keys), busy eligibility gates (blocked, reservation, phase, queue, pending,
checkpoint, sealed lifecycle), POST malformed/invalid/conflicting requests,
preview mismatch and source change, stop-stream/crypto gates, pending fences,
local/history changes, destination conflict, already-current and matching-prior
rotation paths, full rotation with encrypted capsule read-through, replay and
conflict, `verifyPrepared` success/mismatch/pending/missing-row cases,
`hasPending` variants and `clear`.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 1000 iterations
per round, median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `providerRepairStable` | 4.240 us | `providerRepairKeyCredential` | 3.207 us |
| `providerRepairParseRequest` | 3.012 us | `providerRepairParseRepair` | 9.748 us |
| `providerRepairSelected` | 6.528 us | `providerRepairSource` | 6.046 us |
| `providerRepairPreviewPlan` | 13.216 us | `providerRepairEligible` (idle) | 1.826 us |
| `providerRepairHistoryGate` (match) | 3.788 us | `providerRepairExistingPlan` (historical) | 13.141 us |
| `providerRepairCurrentGate` (rotate) | 1.777 us | `providerRepairCompleteRow` | 5.019 us |
| `providerRepairErrorReply` (known) | 1.664 us | | |

Stable JSON canonicalization (JavaScript string escaping, sorted keys, JS
number formatting, depth/size bounds), key/request/repair validation (field,
format, UTF-16, safe-integer and metadata depth limits), selection/source/prior
matching, identity/preview hash-input projection, eligibility/checkpoint/
history/capsule-metadata/bundle/source/destination/current/activation/restored/
pending/warm/prepare/preview-match/pending-limit gates, row creation/completion
and credential create/activate descriptors, and exact route/reply/error bodies
now run in `provider_repair.blood`. TypeScript retains Durable Object storage/
transactions, R2/checkpoint encryption, decryption and body cancellation,
OpenCode port calls, SHA-256 hashing, clocks (`Date.now`), error classes/throw
mapping, `Response` construction and async orchestration. Reused instead of
duplicating: `conversation_admissions.blood` JSON/ordered-object/strict-equality
helpers (`ca_set`, `ca_opt_field`, `ca_field_string`, `ca_raw_json`,
`ca_strict_option_eq`), `slack_forms.blood` `js_number`/`js_number_to_string`,
`objective_evidence.blood` UTF-16 comparison for sorted keys,
`control_plane.blood` `ctrlp_js_string` coercion and `abi.blood` JSON/UTF-16
helpers. The module adds no top-level wasm initialization.

### Wave added on 2026-12-25 (turn-execution decisions)

A 9-scenario differential run compared the archived `git archive HEAD`
`src/conversation/turn-execution.ts` (imports rewritten to this checkout's
modules) with the Blood-backed wrapper in the same Bun process using in-memory
Durable Object storage/transactions, the real conversation store, mocked
OpenCode context/permission reads, delivery/Slack/job/telemetry/checkpoint seams,
a fixed clock and ordered effect logs. State (including own undefined keys),
events, delivery/Slack bodies, job schedules, usage context calls, counters and
log fields matched exactly (0 diffs) across successful settlement,
missing-cost pause, stalled-settlement close, Slack question delivery and
backoff, permission notification delivery and failure, stream usage-event
classification/end scheduling, and final-reply failure settlement.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, median of 7 rounds,
microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `streamEvent` | 3.285 us | `pumpLatch` | 1.698 us |
| `pumpContinuation` | 3.856 us | `pausePlan` | 12.460 us |
| `stalledClosePlan` | 13.785 us | `settlePrelude` | 8.076 us |
| `questionPrepare` | 16.221 us | `questionPostPlan` | 34.310 us |
| `permissionNotification` | 7.661 us | `telemetryPlan` | 5.243 us |

Streaming event classification/counts/triggers, pump latch/phase/observe/
continuation gates, stalled-settlement and pause/close plans, completion and
terminal-usage + public-reply + release/outcome/report/slack-reply/telemetry
plans, permission notification decisions and Slack question prepare/card/retry/
announce decisions now run in `turn_execution.blood`. TypeScript retains
store/DO storage and transactions, `mutateConversation`, OpenCode/container
network I/O and streams, timers/timeouts, clocks (`Date.now`), error extraction/
classes, counters/events/logging/telemetry emission, `ConversationTurnRetry`
delegation and orchestration. Reused instead of duplicating: `abi.blood` and
`conversation_admissions.blood` ordered-object/JSON/undefined helpers,
`slack_forms.blood` form rendering/hints/buttons and JS number formatting,
`messages.blood` `failure_key_text`, `turns.blood` `has_verified_stop`,
`settlement.blood` `BACKOFF_AFTER_MS`, and
`workspace_review_evidence.blood` `review_evidence_slice_utf16` for section
text. The module adds no top-level wasm initialization.

### Wave added on 2026-12-25 (native-check registration decisions)

An 84-scenario differential run compared the archived `git archive HEAD`
`src/conversation/native-check-registration.ts` (imports rewritten to this
checkout's modules) with the Blood-backed wrapper in the same Bun process using
mock embedded hosts/writers, grant instances with replaced revocation seams,
fake request/json failures, admission hooks and ordered effect logs. Returned
grants/lookup state, `writeAvailable`, maintenance short-circuit probe order
and results/errors, connect target constructor/options/ordering/error outcomes,
revoke status/headers/body and `json`/`admission`/`revoke` call log, passive
route returned Responses/undefined and dispatch log matched exactly (0 diffs)
across source/writer truthiness matrix, active/upgrade/workspace/provider
maintenance branches plus rejections, missing host/grants/writer and throwing
connect/writer connect, unavailable vs parse-reject and body validation shapes
(null/false/0/strings/arrays/objects/extra/non-string/duplicate/special
turnID), revoked true/false/admission/revoke throws, and every route branch,
method case and path boundary including trailing newline and prefix near-misses.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `nativeCheckRegistrationPlan` (register) | 0.716 us | `nativeCheckMaintenancePlan` (probe) | 0.748 us |
| `nativeCheckMaintenanceStep` (continue) | 0.788 us | `nativeCheckConnectPlan` (writer) | 0.907 us |
| `nativeCheckRevokeGate` (unavailable) | 0.697 us | `nativeCheckRevokePlan` (valid) | 1.171 us |
| `nativeCheckRevokePlan` (invalid) | 1.159 us | `nativeCheckRevokeResult` (revoked) | 0.721 us |
| `nativeCheckPassiveRoute` (collector) | 0.883 us | `nativeCheckPassiveRoute` (none) | 0.737 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `createOperatorNativeCheckGrants` (source + writer) | 0.049 us | 0.722 us | 14.71x |
| `nativeCheckMaintenance` (active) | 0.072 us | 0.655 us | 9.07x |
| `nativeCheckPassiveRoute` (no match) | 0.541 us | 0.820 us | 1.52x |
| `revokeOperatorNativeCheckGrant` (invalid body) | 0.356 us | 1.093 us | 3.07x |

Embedded source/writer grant-creation gating and writer availability
projection, ordered maintenance short-circuit plan/steps, host/grants/writer
connect ordering, revoke unavailable/read/validation/result status and body
plans, and passive route path/method/branch precedence now run in
`native_check_registration.blood`. TypeScript retains WeakMap authority storage,
grant/native-check/writer construction, host wiring, collector config closures,
`Request.json` reading/short-circuiting, admission locking and `grants.revoke`,
`Response.json`, error propagation and async orchestration. Reused instead of
duplicating: `workspace_project_setup_report.blood` intent/report constants,
`workspace_offline_setup_report.blood` offline receipt segment,
`workspace_review.blood` restore path and check-path predicate, and `abi.blood`
JSON decode/write helpers. The module adds no top-level wasm initialization.

Verification for this wave: `bun run build:blood` produced 15,350,848 bytes
(sha256 `a5eff1fcd23d22521304521e1ffedd140d2cd009c86fa6c83f296d1cc8552ed9`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,184 tests (8 new); `bun test tests` passed
1,401 tests / 184 files; targeted worker suites
`test/turn-native-check.test.ts`, `test/workspace-check-dispatch.test.ts` and
`test/native-check-grants.test.ts` passed 39 tests / 3 files; `bun run
typecheck`, `bun run check:quality`, `bun run check:config` and `bun run
build:ui && bun run check:client-bundle` exited 0; `bun run test:workers` was
left to parent integration.

### Wave added on 2026-12-25 (OpenCode native-check tool decisions)

A 126-scenario differential run compared the archived `git archive HEAD`
`src/conversation/native-check-tools.ts` with the Blood-backed wrapper in the
same Bun process using identical input/context values, mocked `port`/`onError`
callbacks and effect results. Returned identity objects and errors, plugin ids,
ordered tool descriptors and exact schemas, setup freshness and rejection
outcomes, execution content/errors, port-call arguments/order and `onError`
traces matched exactly (0 diffs) across valid/invalid/permissive identifiers and
contexts (missing fields, non-strings, arrays, inherited/non-enumerable fields,
getter access order and throws, symbols/bigints/functions, JS JSON boundary
edge cases), single-argument inputs (shapes, extra/missing keys, undefined and
non-JSON values, array custom keys, UUID case/version/variant/length/character
boundaries), input-before-context error precedence, writer/check plugins,
setup-twice freshness, transform rejection, synchronous port throws, rejected
start/wait, JSON.stringify BigInt/cyclic failures, result undefined/null/scalar/
array/object field order, missing `onError`, throwing `onError`, and result-tool
key mismatch.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `nativeCheckToolsIdentity` (valid) | 1.490 us | `nativeCheckToolsIdentity` (invalid context) | 2.421 us |
| `nativeCheckToolsIdentity` (invalid identity) | 1.474 us | `nativeCheckToolsInput` (valid) | 1.317 us |
| `nativeCheckToolsInput` (arguments) | 0.854 us | `nativeCheckToolsInput` (identity) | 1.213 us |
| `nativeCheckToolsPlan` (check) | 2.827 us | `nativeCheckToolsPlan` (writer) | 2.854 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `openCodeToolIdentity` (valid) | 0.030 us | 1.535 us | 50.4x |
| `openCodeToolIdentity` (invalid context) | 0.242 us | 2.749 us | 11.4x |
| `nativeCheckTools` setup (check) | 0.437 us | 6.304 us | 14.4x |
| check execute start (mocked port) | 0.290 us | 3.307 us | 11.4x |
| check execute invalid input (mocked) | 0.807 us | 1.765 us | 2.2x |

OpenCode tool context/identifier validation, single-argument own-key and UUID
identity gates, and ordered check/writer plugin and tool descriptor/schema
projection now run in `native_check_tools.blood`. TypeScript retains the
CodeMode execution closure, `port().start`/`wait` I/O, async result
`JSON.stringify`, `onError` awaiting/rethrow, JSON boundary encoding and
orchestration. Reused instead of duplicating: `workspace_file_tools.blood`
bounded identifier validation, `workspace_check.blood` UUID validation (the
existing `CHECK_UUID` shape), `abi.blood` JSON decode/write helpers and
`stored-json.ts` undefined marker in the ABI encoder. The module adds no
top-level wasm initialization. These are low-frequency tool registration/call
paths; the ratio is the fixed JSON/wasm crossing cost, and absolute cost stays
under 7 us per synchronous decision or mocked tool call.

Verification for this wave: `bun run build:blood` produced 15,425,261 bytes
(sha256 `aa5b8da0ca10f753fd1cc1ef10e88a4a5831a72abdac691e6ea217df2b79c32b`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,198 tests (4 new); targeted `bunx vitest run
test/workspace-file-tools.test.ts test/native-check-grants.test.ts
test/turn-native-check.test.ts` passed 17 tests / 3 files; `bun test tests`
passed 1,406 tests / 185 files; `bun run typecheck`, `bun run check:quality`,
`bun run check:config` and `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.
