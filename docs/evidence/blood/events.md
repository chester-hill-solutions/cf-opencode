# Slack ingress, telemetry, jobs and memory

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](runtime.md) · [Next](transfer.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 4264–4868.
Results and references to “current” apply to the revisions described below.

- [Slack ingress](#wave-added-on-2026-12-25-slack-ingress)
- [conversation runtime decisions](#wave-added-on-2026-12-25-conversation-runtime-decisions)
- [provider-account decisions](#wave-added-on-2026-12-25-provider-account-decisions)
- [conversation lifecycle telemetry decisions](#wave-added-on-2026-12-25-conversation-lifecycle-telemetry-decisions)
- [conversation event-stream decisions](#wave-added-on-2026-12-25-conversation-event-stream-decisions)
- [harness-feedback-work decisions](#wave-added-on-2026-12-25-harness-feedback-work-decisions)
- [workspace GitHub CI decisions](#wave-added-on-2026-12-25-workspace-github-ci-decisions)
- [conversation jobs schedule and dispatch decisions](#wave-added-on-2026-12-25-conversation-jobs-schedule-and-dispatch-decisions)
- [shadow-memory review decisions](#wave-added-on-2026-12-25-shadow-memory-review-decisions)
- [runtime-access identity decisions](#wave-added-on-2026-12-25-runtime-access-identity-decisions)
- [repository inspection conversation decisions](#wave-added-on-2026-12-25-repository-inspection-conversation-decisions)
- [memory-port request and projection decisions](#wave-added-on-2026-12-25-memory-port-request-and-projection-decisions)

## Migration notes

### Wave added on 2026-12-25 (Slack ingress)

`src/slack-ingress.ts` keeps `handleSlackIngress` and `wantsReply`. The
`slack_ingress_plan` export in `slack_ingress.blood` selects request and
signature gates, canary lookup versus claim, ownership acknowledgement,
callback filtering, reply and thread targets, event IDs, tenancy outcomes,
access and intake responses, and accepted keys. The host passes facts at each
effect boundary. It verifies the raw body before routing, checks the actor
before planning a reply, and schedules receipt and conversation registration
only after durable acceptance, using the returned key on redelivery.

The host retains JSON parsing, native errors, HTTP and Durable Object calls,
logging state and `waitUntil`. The signing secret and original event (including
attachments) stay on the host. Blood reuses `conversation_admissions.blood`
JSON helpers, `message_pipeline.blood` string conversion and
`work_turn_link.blood` key validation. Moving the explicit unbound-channel
fallback removed one pinned TypeScript tenancy allowance. Six Blood regressions
cover the gates, ownership shape, admission, reply targeting, tenancy and intake.

`bun run build:blood` produced 18,040,132 bytes, zero WebAssembly imports,
SHA-256 `2807088f30131c8809be55e74eebef83443e3cc3d44792beffd60b4326917578`.
`check:blood` passed with 85 existing advisories in `slack_commands.blood`;
`test:blood` passed 1,414 tests. Targeted Slack and tenancy Bun tests passed
162/162 across 14 files. Workers routing, code chat, canary routing, actor,
intake, errors and interaction feedback passed 52/52 across seven files.
`typecheck` and `check:quality` passed without raising baselines.

A temporary Bun differential against `git show HEAD:src/slack-ingress.ts`
at `28d24101` matched 2,016 `wantsReply` cases and 2,343 mocked ingress
cases, comparing responses, thrown errors and ordered effect traces.
Median of five warmed local runs: 50,000 reply checks per run averaged
0.14 µs/call before and 1.56 µs after; 5,000 accepted callbacks per run
averaged 4.52 µs before and 18.27 µs after. The measurements include the
JSON/Wasm boundary and mock effects; signature verification, network and
storage latency are excluded.

### Wave added on 2026-12-25 (conversation runtime decisions)

A 27-scenario differential run compared the archived `git archive HEAD`
`src/conversation/runtime.ts` with the Blood-backed wrapper in the same Bun
process. Deterministic `Date.now`, `setTimeout`, `AbortSignal.timeout` and
global `fetch` seams plus mocked container/network/startup/snapshot/
authorization/lifecycle/observation/telemetry ports captured outcomes, state
getters, ordered channel calls, span attribute calls, logs and telemetry
envelopes. All 27 scenarios matched exactly (0 diffs) across state transitions
and confirmed-stopped precedence, no-container stop, already-stopped stop,
destroy success/failure, image and snapshot start option merges, inactivity and
telemetry ordering, snapshot stale fallback/reloaded options, prepare and image
failure paths, `ensureReady` coalescing/rejection, one-shot inactivity and
rejected timeout, raw-port health success/retry/300-attempt exhaustion, snapshot
90-attempt fallback recovery/stop-unconfirmed/300-attempt exhaustion, port 4000
transport and control-host rewrite/authorization/OpenCode prefix, direct 4001
authorization, and warm-control empty-token, unavailable-runtime, running
container, transport and container-URL paths.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 2000 iterations
per round, median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `conversationRuntimeConstants` | 2.816 us | `conversationRuntimeConfirmedStopped` | 0.712 us |
| `conversationRuntimeInactivityPlan` | 0.686 us | `conversationRuntimeStatePlan` | 0.708 us |
| `conversationRuntimeRecordProof` | 0.798 us | `conversationRuntimeMarkVerified` | 0.810 us |
| `conversationRuntimeStopDecision` | 0.829 us | `conversationRuntimeStopSuccessPlan` | 0.661 us |
| `conversationRuntimeStopFailurePlan` | 0.626 us | `conversationRuntimeStartPlan` | 1.005 us |
| `conversationRuntimeStartSuccessPlan` | 1.550 us | `conversationRuntimeStartFailurePlan` | 0.553 us |
| `conversationRuntimePortMode` | 0.754 us | `conversationRuntimePortPlan` | 0.771 us |
| `conversationRuntimeNetworkPlan` | 1.132 us | `conversationRuntimeAuthorizationHeader` | 0.739 us |
| `conversationRuntimeWarmTokenGate` | 0.699 us | `conversationRuntimeWarmContainerGate` | 0.828 us |
| `conversationRuntimeRawPortEntry` | 0.764 us | `conversationRuntimeReadyPlan` | 0.772 us |
| `conversationRuntimeSnapshotFallbackPlan` | 0.525 us | `conversationRuntimeNotReadyError` | 0.906 us |

Process-local state transition plans, confirmed-stop precedence, inactivity
timeout guard, start/snapshot/stale/fallback lifecycle plans, stop plans, port
mode/plan selection, network source/fetch field-order descriptors, control
authorization headers, warm-control gates, raw-port entry and readiness retry
limits, and exact error strings now run in `conversation_runtime.blood`.
TypeScript retains container binding/start/destroy/getTcpPort calls,
startup/snapshot I/O, `ensureReady` promise coalescing, `Request`/`Response`/
`URL` construction and header mutation, global `fetch`, `AbortSignal.timeout`,
`setTimeout` delays, `Date.now` clocks, telemetry/log emission, error throwing
and async orchestration. Reused instead of duplicating: `readiness.blood`
opencode/control port and no-container constants (exposed as public);
`conversation_admissions.blood` JSON/ordered-object helpers;
`provider_catalog_cache.blood` number values; `slack_forms.blood`
`js_number_to_string`; and `abi.blood` JSON decoding/writing. The module adds
no top-level wasm initialization.

### Wave added on 2026-12-25 (provider-account decisions)

A 7-scenario (34-step) differential run compared the archived `git archive HEAD`
`src/conversation/agent-providers.ts` (imports rewritten to this checkout's
modules) with the Blood-backed wrapper in the same Bun process using mocked
store/cache storage, OpenCode client integration/model/credential/OAuth seams,
a fixed clock, stubbed `crypto.randomUUID` and ordered effect logs. HTTP status,
cache-control/content-type/revision headers, raw body text, store snapshots,
local credential state, Durable Object cache storage, client request sequence,
effect logs and release/use counts matched exactly (0 diffs) across fetch gate
precedence, browse/catalogue/model projection with cache hits/refresh/owner
isolation and no-owner read path, key connect/replace/conflict/disconnect,
OAuth connect/poll pending/complete/receipt/expiry, invalid link/cancel/expired/
complete, load renew failure/retry window/integrationID skip, and recovered
receipts from external credential state.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 1,000 iterations
per round, median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `agentProvidersFetchGate` | 1.694 us | `agentProvidersBrowseCommand` | 1.046 us |
| `agentProvidersQueueAfter` | 0.795 us | `agentProvidersPageReady` | 6.078 us |
| `agentProvidersProjectCatalogue` | 13.755 us | `agentProvidersProjectModels` | 36.372 us |
| `agentProvidersLoadGate` | 1.101 us | `agentProvidersHandlePlan` | 4.606 us |
| `agentProvidersReadPlan` | 1.279 us | `agentProvidersConnectPlan` | 4.861 us |
| `agentProvidersOauthResult` | 7.835 us | `agentProvidersPollPlan` | 6.421 us |
| `agentProvidersPollStatus` | 3.004 us | `agentProvidersCommitPlan` | 5.644 us |

Fetch path/method gating before body parsing, browse-command truthiness,
queue release/failure envelopes, page readiness, catalogue and model
projection/validation (standard method normalization, needsAuth flagging,
turn-model filtering, variants, field order, incomplete errors), load renew
gates/backoff, handle action precedence, read sign-in/kind plans, connect
provider/method plans, OAuth public/internal attempt validation and projection,
poll receipt/expired/recovered/conflict/cancel/complete/status plans with
completion expiry, and commit credential/device-grant gates now run in
`agent_providers.blood`. TypeScript retains Durable Object store/cache,
queue/flight state, OpenCode/provider network I/O, URL parsing, clocks
(`Date.now`), `crypto.randomUUID`, error throwing, `Response`/header
construction and async orchestration. Reused instead of duplicating:
`provider_catalog_cache.blood` credential parsing/number formatting,
`turn_model.blood` model-ref validation, `conversation_admissions.blood`
ordered-object/strict-equality helpers and `abi.blood`. The module adds no
top-level wasm initialization.

### Wave added on 2026-12-25 (conversation lifecycle telemetry decisions)

A 254-scenario differential run compared the archived `git archive HEAD`
`src/conversation/telemetry.ts` (imports resolved to the archived `src/log.ts`)
with the Blood-backed wrapper in the same Bun process using a fixed clock and
captured sink envelopes, trace-getter call counts and thrown getter/sink paths.
Serialized envelopes (including property order), sink calls, trace getter calls
and observational swallowing matched exactly (0 diffs) across all 39 allowlisted
events, unknown/missing/non-string events, extra/private fields, identifier,
runtime-generation, result, reason-code and numeric boundaries (including
Infinity/NaN markers), trace id valid/invalid/non-string/throw cases and
non-object inputs.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm |
| --- | ---: |
| `conversationTelemetryPlan` (full fields) | 4.269 us |
| `conversationTelemetryPlan` (minimal) | 0.921 us |
| `conversationTelemetryPlan` (invalid event) | 0.576 us |
| `conversationTelemetryTraceId` | 0.536 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `emitConversationTelemetry` (full fields) | 0.361 us | 5.736 us | 15.90x |
| `emitConversationTelemetry` (minimal) | 0.240 us | 1.213 us | 5.05x |
| `emitConversationTelemetry` (invalid event) | 0.037 us | 0.649 us | 17.65x |

Event allowlist/component classification, identifier/generation/reason/trace
validation, result and numeric gates and ordered envelope field projection now
run in `conversation_telemetry.blood` through `conversation_telemetry_plan`
and `conversation_telemetry_trace_id`; TypeScript keeps the clock, trace
getter try/catch, sink/`logEvent` emission, outer observational catch and the
static telemetry checker's literal contract. Reused instead of duplicating:
`conversation_admissions.blood` (`ca_input_object`, `ca_opt_field`,
`ca_field_string`, `ca_field_number`, `ca_str_json`, `ca_num_json`) and
`abi.blood` JSON/number decoding. The module adds no top-level wasm
initialization.

### Wave added on 2026-12-25 (conversation event-stream decisions)

A 66-scenario differential run compared the archived `git archive HEAD`
`src/conversation/event-stream.ts` (imports rewritten to this checkout's
`events` module and a minimal `LifecycleCapability` stand-in so it loads
outside workerd) with the Blood-backed wrapper in the same Bun process using
in-memory replay stores, observable lifecycle job traces, fake stream
controllers, a fixed clock and captured response status/headers/frame text.
Store calls (`oldestSeq`, `eventsAfter(lastID)`), chunk ordering, reset
precedence, subscriber membership, pre/post-enqueue slow-queue drops, close
throw handling, heartbeat cancel/keep/push descriptors, `jobs.get`/`cancel`/
`push` traces, post-delivery slow-drop rescheduling, `onStart` cancellation,
publish catch paths, store and push failures matched exactly (0 diffs) across
the full Last-Event-ID matrix (absent/null/empty/zero/positive/negative/
clamped/hex/whitespace/NaN/±Infinity) and oldest-sequence variants.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, median of 7
rounds, microseconds per call; TypeScript column is the equivalent original
expression/frame loop):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `eventStreamLastEventId("2")` | 0.008 us | 0.468 us | 58.78x |
| `eventStreamOpenPlan` (reset + 2 replay) | 4.398 us | 7.645 us | 1.74x |
| `eventStreamEnqueuePlan(true, -65536)` | 0.017 us | 0.753 us | 44.32x |
| `eventStreamHeartbeatPlan(1, false, 1000)` | 0.016 us | 1.236 us | 75.86x |
| `eventStreamJobPlan("heartbeat")` | 0.006 us | 0.651 us | 118.02x |
| `eventStreamReschedulePlan("heartbeat", 1, 1000)` | 0.007 us | 0.970 us | 148.04x |
| `eventStreamConstants()` | 0.010 us | 0.629 us | 63.54x |
| `eventStreamResponsePlan()` | 0.009 us | 0.170 us | 18.02x |

Last-Event-ID parsing, reset/replay/connected ordered frame plans (reusing
`events.blood` `format_sse_text` and `slow_subscriber`), response status/header
plans, enqueue/post-enqueue/drop decisions, heartbeat job descriptors and
reschedule plans now run in `event_stream.blood`. TypeScript retains
`EventReplayStore` reads, `ReadableStream`/`Response` construction,
`TextEncoder` encoding, lifecycle job RPC, clocks (`Date.now`), subscriber
`Set` membership and async error/catch orchestration. Reused instead of
duplicating: `events.blood` (`format_sse_text`, `slow_subscriber`),
`slack_forms.blood` (`js_number`, `js_number_to_string`),
`conversation_admissions.blood` field readers, `messages.blood`
`json_property` and `abi.blood` text/JSON helpers. The module adds no top-level
wasm initialization.

### Wave added on 2026-12-25 (harness-feedback-work decisions)

A 48-scenario differential run compared the archived `git archive HEAD`
`src/conversation/harness-feedback-work.ts` (imports rewritten to this
checkout's modules) with the Blood-backed wrapper in the same Bun process using
in-memory Durable Object storage/transactions and locks, a mocked conversation
store and admissions port, fixed `Date.now` values, deterministic
`crypto.randomUUID` values, mocked GitHub `fetch` responses, captured
`console.log` events and ordered effect logs. Path classification, issue-work
dispatch precedence, admit/defer method gates, key derivation and authorization,
workspace/verification/enqueue gates, receipts and replays, pending reuse/
creation/expiry, status/dueAt log field order, verification entry/lookup/retry/
exhaustion/backoff advance plans, malformed JSON and malformed delivery
TypeError behavior, storage contents, effect order, responses and logs matched
exactly (0 diffs) across all scenarios.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 1000 iterations
per round, median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `harnessFeedbackWorkPath` | 0.533 us | `harnessFeedbackIssueWorkPath` | 0.485 us |
| `harnessFeedbackIssueWorkAction` | 1.997 us | `harnessFeedbackWorkRoute` | 0.732 us |
| `harnessFeedbackMethodGate` | 0.973 us | `harnessFeedbackDelivery` | 5.771 us |
| `harnessFeedbackReceiptPlan` | 1.427 us | `harnessFeedbackGetPlan` | 1.590 us |
| `harnessFeedbackPriorPlan` | 1.685 us | `harnessFeedbackVerificationRequired` | 0.463 us |
| `harnessFeedbackVerificationGate` | 3.370 us | `harnessFeedbackWorkspaceGate` | 3.244 us |
| `harnessFeedbackEnqueueGate` | 1.242 us | `harnessFeedbackPendingReuse` | 5.363 us |
| `harnessFeedbackPendingNew` | 6.422 us | `harnessFeedbackDeferResponse` | 4.893 us |
| `harnessFeedbackVerifyEntry` | 5.557 us | `harnessFeedbackLookupPlan` | 1.385 us |
| `harnessFeedbackAdmitRetry` | 1.127 us | `harnessFeedbackAdvancePlan` | 12.230 us |

Path and issue-work route/dispatch/agent precedence, method gates, delivery key
coercion/authorization and prompt construction, receipt/replay/conflict/error
plans, workspace and verification gates, deferred-pending reuse/creation and
exact response/log field order, verification entry/lookup classification,
admission retry mapping and advance delete/write/exhausted/backoff plans now
run in `harness_feedback_work.blood`. TypeScript retains Durable Object
storage/transactions/locks, conversation store reads, clocks (`Date.now`),
UUIDs (`crypto.randomUUID`), `newTurn`/`turnDigest` hashing, GitHub lookup
I/O, scheduler/logEvent effects, `Response` construction, error classes/throw
mapping (including native property-access TypeError behavior for malformed
delivery shapes) and async orchestration. Reused instead of duplicating:
`workspace_repository.blood` selection equality, `conversation_key.blood`
branch classification, `agent_tools.blood` path classification,
`control_plane.blood` JS string coercion,
`conversation_admissions.blood` JSON/ordered-object/strict-equality helpers,
`slack_forms.blood` JS number formatting and `abi.blood` JSON/UTF-16 helpers.
The module adds no top-level wasm initialization. Built wasm:
15,348,951 bytes raw (sha256 `cbbeac56a5a0b1436eca3df4fc72954749d00fde98b9374ed438586ff759a1d3`).

### Wave added on 2026-12-25 (workspace GitHub CI decisions)

A 43-scenario differential run compared the archived `git archive HEAD`
`src/conversation/workspace-github-ci.ts` (imports rewritten to this
checkout's modules) with the Blood-backed wrapper in the same Bun process using
in-memory Durable Object storage with structured clones, mocked store/settings/
credential/head/admission seams, a fixed clock (`Date.now`) and mocked GitHub
repository/run responses. Returned read values, HTTP status, header entries and
body text, ordered effect logs, stored history JSON (including property order)
and cleared state matched exactly (0 diffs) across missing/throwing settings,
empty/invalid/mismatched/invalid-link/valid retained history reads, head
null/mismatch/observed/unverified reads, GET/missing/wrong authority,
malformed/extra/missing selection, 64-character revision rejection, body
rejection, busy refresh, observe settings/state/head gates, GitHub
error/redirect/invalid responses, provider-race state change, admission
state/head races, prior history schema/repository-ID failures,
run/observation merge ordering and latest-attempt/updatedAt/completed-status
precedence, different-revision retention, refresh-then-clear, reversed binding
key order and sequential refreshes.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `workspaceGitHubCIHistory` (valid) | 21.503 us | `workspaceGitHubCIHistory` (invalid) | 5.508 us |
| `workspaceGitHubCIReview` (observed) | 6.554 us | `workspaceGitHubCIReview` (unknown) | 3.826 us |
| `workspaceGitHubCILatestRun` | 3.389 us | `workspaceGitHubCIUpdatedHistory` | 10.567 us |
| `workspaceGitHubCIRefreshPlan` (method) | 0.692 us | `workspaceGitHubCIRefreshPlan` (observe) | 1.158 us |
| `workspaceGitHubCIErrorPlan` (changed) | 0.604 us | `workspaceGitHubCICommitPlan` (commit) | 15.854 us |

Retained history validation/normalization (strict object closures, safe
integer/timestamp bounds, commit/tree patterns, run-name JS trim and code-point
limits with Cc/Cf refusal, status/conclusion pairing, run/revision limits,
receipt parsing/equality and exact run-link validation), observation matching,
review-state classification, latest-run attempt/updatedAt/completed-status
precedence, updated-history replacement/order/dedupe/limit, refresh
route/method/authority/selection/commit/body/busy/error precedence, ordered
error plans and the admission-time repository-id/obsolescence/commit plan now
run in `workspace_github_ci.blood`. TypeScript retains storage/store/settings/
credential I/O, GitHub network calls, clocks (`Date.now`), admission
orchestration, error classes/throw mapping, `Request`/`Response` construction
and refresh-flag orchestration. Reused instead of duplicating:
`workspace_review.blood` authority/matches-head/raw-binding/error-plan helpers
and `WR_NO_STORE`, `workspace_repository.blood` receipt parsing and canonical
binding JSON, `repository_inspection.blood` `is_control_or_format`,
`workspace_github_ci.blood` `github_ci_run_url`,
`conversation_admissions.blood` ordered-object helpers, `slack_forms.blood`
number formatting through the run URL, and `abi.blood` JSON/trim/UTF-16
helpers. The module adds no top-level wasm initialization; the built artifact is
15,373,841 bytes raw, 4,039,621 bytes gzip (sha256
`58403c59811478960ed1dc9a5f69087847518cdb7ae89027fba641f07b62930e`).

### Wave added on 2026-12-25 (conversation jobs schedule and dispatch decisions)

A 329-scenario differential run compared the archived `git archive HEAD`
`src/conversation/jobs.ts` (import rewritten to a minimal LifecycleCapability
stand-in so both versions load in the same Bun process) with the Blood-backed
wrapper using identical fake Lifecycle job queues, ordered effect logs and a
fixed clock. Schedule validation precedence, exact unknown-kind/timestamp error
messages, all 13 job kinds, unsafe/non-finite/non-number time fences, payload
spread order and `dueAt` overwrite position, prior-owner coalescing across
every owner field and function/time boundary, push failure propagation,
`onStart`, `cancel`/`getPayload`/`has`, host-task/alarm-work/memory-limit
delegation, and `onJob`/`onJobError` matched/stale function classification
(with normalized payload field order and filtered invalid values) matched
exactly (0 diffs).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5,000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm |
| --- | ---: |
| `conversationJobsScheduleValidate` (valid) | 1.126 us |
| `conversationJobsScheduleValidate` (invalid) | 1.020 us |
| `conversationJobsSchedulePlan` (no prior) | 5.053 us |
| `conversationJobsSchedulePlan` (coalesced prior) | 8.371 us |
| `conversationJobsDispatchPlan` (matched) | 3.892 us |
| `conversationJobsDispatchPlan` (unmatched) | 1.310 us |

Same-process wrapper comparison (warmed, 3,000 iterations, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `ConversationJobs.schedule` | 1.739 us | 6.460 us | 3.71x |
| `ConversationJobs.onJob` (matched) | 3.366 us | 4.172 us | 1.24x |

Schedule descriptor/timestamp validation, safe-integer ordering, owner-
coalesced effective time, ordered payload spread with `dueAt` and the durable
Lifecycle push body, plus function-to-kind/handler dispatch classification and
payload normalization now run in `conversation_jobs.blood`. TypeScript retains
Lifecycle capability installation, SDK queue schema initialization
(`jobs.list`), prior-row reads (`jobs.get`), push/cancel RPC, host-context hops,
handler dispatch, host-task/alarm-work tracking and error throwing. Reused
instead of duplicating: `job_descriptors.blood` kind/function tables,
`payload_from_cursor` and `coalesced_time_value`,
`conversation_admissions.blood` ordered-object/JSON field helpers and
`abi.blood` JSON input helpers. The module adds no top-level wasm
initialization.

Verification for this wave: `bun run build:blood` produced 15,405,100 bytes
(sha256 `a94dd2f8cfbfd5d968512aceec8e2a2122c1bcea5a12b7dfafb3ead881c22782`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,200 tests (6 new); `bun test tests` passed
1,409 tests / 186 files; targeted worker suite
`test/conversation-jobs.test.ts` passed 11 tests; `bun run typecheck`, `bun run check:quality`,
`bun run check:config` and `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Wave added on 2026-12-25 (shadow-memory review decisions)

A 63-scenario differential run compared the archived `git archive HEAD`
`src/conversation/memory-shadow.ts` with the Blood-backed wrapper in the same
Bun process using identical in-memory storage seams, mocked decision ports and
mocked `fetch`, deterministic clocks, and both classes sharing the same fixtures.
Record field order, omitted optional fields, fallback error text/position,
configuration defaults/empty and nullish values, fetch request URL/headers/body,
storage get/put operation order, list normalization, append cap/order, thrown
non-Error values and invalid/null/scalar provider results matched exactly (0
diffs across 63 scenarios).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `memoryShadowConstants` | 0.596 us | `memoryShadowConfig` (default model) | 1.980 us |
| `memoryShadowConfig` (unconfigured) | 1.431 us | `memoryShadowRecord` (full) | 4.391 us |
| `memoryShadowRecord` (fallback error) | 3.414 us | `memoryShadowList` (20 records) | 29.199 us |
| `memoryShadowAppend` (20 records) | 35.086 us | `blood record projection` (reference) | 5.157 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `ConversationMemoryShadow.review` (mocked port/storage) | 10.069 us | 84.624 us | 8.40x |
| `ConversationMemoryShadow.list` (20 records) | 0.138 us | 46.771 us | 337.90x |
| old TS record projection (reference) | 0.422 us | 5.157 us | 12.22x |

Deployment configuration gating, nullish model defaulting, source/decision
validation, ordered record projection (including omitted verdict/provider fields
and trailing fallback error), stored-list normalization and newest-first bounded
append planning now run in `memory_shadow.blood`. TypeScript retains storage
reads/writes and error swallowing, clocks, decision provider calls/timeouts/catch
fallback, error message coercion, request construction and async orchestration.
Reused instead of duplicating: `conversation_admissions.blood` JSON/ordered
object/string helpers and `abi.blood` JSON/truthiness helpers; the shared
record JSON shape lives in `src/blood/types.ts`. The module adds no top-level
wasm initialization. These review/list operations are low-frequency; the JSON
copy in `list`/`append` is the main fixed cost for the bounded 20-record list.

Verification for this wave: `bun run build:blood` produced 15,675,032 bytes
(sha256 `971dffe90b06c18748e55515937712c24536c573b9453bb455ef7a32bfb3cfc7`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,215 tests (3 new); targeted `bunx vitest run
test/memory-shadow.test.ts test/turn-settlement.test.ts` passed 19 tests / 2
files; `bun test tests` passed 1,406 tests / 185 files; `bun run typecheck`,
`bun run check:quality`, `bun run check:config` and `bun run build:ui &&
bun run check:client-bundle` exited 0; `bun run test:workers` was left to
parent integration.

### Wave added on 2026-12-25 (runtime-access identity decisions)

An 8-scenario differential run compared the archived `git archive HEAD`
`src/conversation/runtime-access.ts` (with its sibling `runtime-gate.ts`)
with the Blood-backed wrapper in the same Bun process using mocked
preparation/availability/completion seams, deferred gates and port objects.
The warm-identity matrix (ready/running/port/generation combinations),
`useWarm` identity matrix and availability/warm/callback failure paths,
`useReady` successful use, stale-port re-prepare gap, strict-current-ready and
strict-current-running truthiness, captured falsy identity, changed port and
generation, undefined-vs-empty generation, operation/availability/completion
hook failures with gate release, shared use vs queued exclusive transitions,
and prepare coalescing matched exactly (0 diffs across 304 compared
outcome/field leaves, byte-identical canonical JSON).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `runtimeAccessWarmGate` (warm) | 0.801 us | `runtimeAccessWarmGate` (unavailable) | 0.817 us |
| `runtimeAccessReadyMatch` (matched) | 1.494 us | `runtimeAccessReadyMatch` (mismatch) | 1.468 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `ConversationRuntimeAccess.warm` (ready) | 0.013 us | 0.871 us | 66.8x |
| `ConversationRuntimeAccess.warm` (cold) | 0.010 us | 0.874 us | 86.4x |
| `useWarm` unavailable rejection | 0.817 us | 1.810 us | 2.21x |

Warm identity eligibility, the warm-borrow gate and its exact error string, and
prepared-port currency matching across the runtime gate now run in
`runtime_access.blood`. TypeScript retains the fair use/exclusive gate,
promise coalescing, demand epoch and activity counters, `prepareOwned`/
`assertAvailable`/`assertWarm`/`identity`/`onUseComplete` callbacks, port
and network I/O, port I/O, error throwing and async orchestration. Reused
instead of duplicating: `conversation_runtime.blood`'s
`CR_WARM_RUNTIME_ERROR` constant and `conversation_admissions.blood`'s
`ca_bool_json` helper, plus `abi.blood` JSON/UTF-8 helpers. The module adds no
top-level wasm initialization. These decisions run on every warm-runtime borrow
or stale-port retry; the ratio is the fixed JSON/wasm crossing cost and the
absolute cost stays under 1 us for the warm gate and under 1.5 us for port
currency matching.

Verification for this wave: `bun run build:blood` produced 15,687,970 bytes
(sha256 `b5b56f3735564198f3ccdd4620f5f2ef1374ab1257b29919ae7495eea6ea0ae5`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,216 tests (4 new); targeted
`bun test tests/runtime-access.test.ts tests/runtime-gate.test.ts` passed 14
tests / 2 files; `bun test tests` passed 1,406 tests / 185 files; `bun run
typecheck`, `bun run check:quality`, `bun run check:config` and `bun run
build:ui && bun run check:client-bundle` exited 0; `bun run test:workers` was
left to parent integration.

### Wave added on 2026-12-25 (repository inspection conversation decisions)

A 78-scenario differential run compared the archived `git archive HEAD`
`src/conversation/repository-inspection.ts` (imports rewritten to this
checkout's modules) with the Blood-backed wrapper in the same Bun process using
mocked store, client permission, admission-lock and runtime-upgrade seams, a
fixed clock and ordered effect logs. HTTP status/body/headers or boolean result,
effect logs (including ordered grant/use/reply field order) and stored state
matched exactly (0 diffs) across pending upgrade; phase/session/turn/binding/
turn-state gates; cancellation true/false/0/empty/null/absent/truthy-array;
pending absent/wrong session/prototype key; client id/session mismatch and
absent/null client request `TypeError` class; approve shell/protected path/
metadata/resources; unknown decisions falling through to approve; redirect
success and second-get turn/pending/binding changes/non-shell; new, null and
active grants; matching acknowledged/unacknowledged/null-ack uses; wrong
operation/path; expired, wrong-binding, wrong-session and exact-boundary prior
grants carrying uses; 199/200-use audit boundaries and prior-match bypass; first
and ignored-second transition results; post-transition binding/pending/turn
changes; search/list operations; and apply prechecks, upgrade, owner/pending,
grant eligibility, new/acknowledged uses, transition/post gates and 200-use
refusal.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations
per round, median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `repositoryInspectionConstants` | 0.945 us | `repositoryInspectionUpgradeGate` | 0.734 us |
| `repositoryInspectionOwner` | 4.064 us | `repositoryInspectionOwnerGate` | 4.445 us |
| `repositoryInspectionActiveGrant` | 2.118 us | `repositoryInspectionRequestGate` | 2.814 us |
| `repositoryInspectionApplyGate` | 2.868 us | `repositoryInspectionClientGate` | 2.536 us |
| `repositoryInspectionRedirectGate` | 2.133 us | `repositoryInspectionRedirectPlan` | 1.065 us |
| `repositoryInspectionGrantPlan` | 1.938 us | `repositoryInspectionReplyPlan` | 6.149 us |
| `repositoryInspectionReplyGate` | 5.586 us | `repositoryInspectionAckPlan` | 4.215 us |
| `repositoryInspectionResultPlan` | 0.680 us | | |

Inspection owner classification, pending ownership, active-grant expiry and
identity matching, request/shell/apply/client/redirect gates, grant creation
and reuse, authorize-use matching and audit limit, reply/ack/result plans and
field order now run in `repository_inspection.blood`. TypeScript retains
storage/store and Durable Object reads/writes, `transitionTurn` and
`clearPermission`, admission locking, the runtime-upgrade query, OpenCode
client permission calls, `Response` construction, clocks passed as `now`,
`TypeError` mapping and orchestration. Reused instead of duplicating: the
existing `repository_inspection.blood` path/request parser and
`InspectionRequestOut`, `turns.blood` `turn_by_id`, `conversation_admissions.blood`
ordered-object `ca_set`/strict-option-equality/number helpers,
`provider_catalog_cache.blood` `provider_catalog_number_value`, and
`abi.blood` JSON/UTF helpers. The module adds no top-level wasm initialization.
This file is a single-path permission gate; every pure decision stays under 6.2
us and all effects preserve the original read/transition/reply/ack/clear order.

Verification for this wave: `bun run build:blood` produced 15,837,440 bytes
(sha256 `b170df2fc7417a5c1ddc25893c1d7f5eadc82217f57f636d1c03f677a51d2c84`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,219 tests (7 new); targeted `bunx vitest run
test/repository-inspection.test.ts` passed 7 tests / 1 file; `bun test tests`
passed 1,406 tests / 185 files; `bun run typecheck`, `bun run check:quality`,
`bun run check:config` and `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Wave added on 2026-12-25 (memory-port request and projection decisions)

A 143-scenario differential run compared the archived `git archive HEAD`
`src/conversation/memory-port.ts` with the Blood-backed wrapper in the same Bun
process using mocked settings/fetch seams, `Response` stubs and ordered fetch
call logs. Returned values (including field order), thrown error names/messages
and fetch arguments matched exactly (0 diffs) across truthy/falsy/unicode and
array/object user queries, context responses with missing/null/falsy/primitive
payloads, malformed JSON, non-ok statuses and settings/fetch throws,
remember/forget bodies with conditional user/by and JSON escaping, write
outcomes covering truthy/falsy entries, error/null fallback precedence and
invalid JSON, and memory-context rendering for absent/falsy/non-object memory,
team-only, user-only and combined blocks. A final spot check after the null
body read guard also matched.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `memoryPortContextUrl` (`U1`) | 0.540 us | `memoryPortContextResult` (team+user) | 3.014 us |
| `memoryPortRememberBody` (user) | 1.091 us | `memoryPortForgetBody` (user) | 0.987 us |
| `memoryPortWriteOutcome` (entry) | 1.912 us | `memoryPortRenderContext` (team+user) | 6.084 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `memoryServices.context` (valid stub) | 0.157 us | 3.821 us | 24.3x |
| `memoryServices.remember` (valid stub) | 0.265 us | 3.369 us | 12.7x |
| `memoryServices.forget` (failure stub) | 0.262 us | 2.459 us | 9.4x |
| `renderMemoryContext` (team+user) | 3.769 us | 6.153 us | 1.6x |

Memory-port settings URL/method/content-type/errors, truthy-user query
encoding, nullish context list projection, ordered remember/forget bodies,
write-outcome precedence and soul/team/user prompt blocks now run in
`memory_port.blood`. TypeScript retains the settings DO `fetch` seam,
`response.json()` parsing/catch, unavailable-error throwing, the native
`body.team` null read, response stub orchestration and async flow. Reused
instead of duplicating: `workspace_profile.blood` `encode_uri_component`,
`message_pipeline.blood` `mp_js_to_string` (promoted from file-private to
shared), `memory.blood` `memory_render_value`,
`conversation_admissions.blood` JSON/ordered-object helpers and `abi.blood`.
The module adds no top-level wasm initialization.

Verification for this wave: `bun run build:blood` produced 15,883,006 bytes
(sha256 `e625d1d134a7420386eaa82372945fc53fb3d581378b1a10198430a0680f181d`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,246 tests (8 new); targeted `bun test
tests/memory-port.test.ts` passed 6 tests and `bunx vitest run
test/memory.test.ts test/memory-shadow.test.ts
test/conversation-slack-adapter.test.ts` passed 37 tests / 3 files; `bun test
tests` passed 1,418 tests / 188 files; `bun run typecheck`, `bun run
check:quality`, `bun run check:config` and `bun run build:ui && bun run
check:client-bundle` exited 0; `bun run test:workers` was left to parent
integration.
