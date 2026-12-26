# Blood backend

Aboiteau delegates backend decisions to one [Blood](https://github.com/anomalyco/blood)
WebAssembly module. TypeScript owns storage, network calls, locks, clocks, cryptography,
native exceptions, public schemas and platform-specific conversions. The per-domain
notes below record successive migrations; the integration notes take precedence
when a newer contract supersedes one of them.

## Integration with main `4749fd61` — 2026-12-26

The merge into `1ff451e1` resolved 168 conflicted paths. Both source inventories
retain all exported names: 3,231 from main and 1,928 from the migration branch
(excluding internal Blood adapters). Comparing two TypeScript source trees directly
also compares their distinct private class identities. A second comparison removed
private and protected members from the comparison model only. The seven remaining
generic differences against main passed explicit bidirectional assignments with
shared type arguments, including all 13 job descriptors and their union. Against the migration branch, 386 structural differences were also present in
main; six more involve retained helpers absent from main. The older branch has
intentionally different contracts:

- Strict tenancy applies even when a historical configuration reports legacy mode.
  The old seed identifier is for inventory only. The historical singleton queue
  type remains importable; reading it never enqueues a message.
- A Slack publication request ID alone returns a 409. Approval needs the saved
  preview, actor, team, channel, thread, expiry and revision. A permission snapshot
  is fenced before publication. Turn history reports availability and replay state.
- Forgetting a memory requires its previewed ID and a positive safe integer index.
  Blood validates the request and orders the body. The host compares the ID at
  that index again inside the storage transaction.
- Model reservations check outstanding liability and pin catalogue pricing.
  The broker's final recheck can confirm the eighth consumed call. It cannot
  increment the counter. Legacy boolean callers remain supported. All 476
  combinations of phase, count, activity and cancellation in a comparison
  matrix matched the independent expected outcomes.
- Transport adapters retain cancellation, deadline and stream ownership.
  Differential checks against main matched 623 backoff, 196 request-body and
  2,166 SSE cases. A separate 756-case memory validation matrix and 72 ordered
  body comparisons matched the current contract. On this Mac, a four-field
  forget body took 1.34 µs through the Wasm portal versus 0.12 µs with native
  JSON serialization (median of seven warm runs of 5,000, Bun 1.4.4). This
  measures serialization only, without a storage or network round trip.

The offline storage graph keeps the job descriptor portal separate from the
backend barrel. This cut the audited bundle from 143 to 14 inputs, including
the binary. A compiled macOS arm64 fixture wrote and reopened the synthetic
receipt and wake in separate processes. Linux network-denial verification
requires the Linux runner.

### Regression evidence

- Two new Blood databases produced the same 19,677,901 bytes (5,226,105
  gzip level 9), SHA-256
  `0b40c5e0c1c5c18f93ccd771ac6a80305d84b745ec964260791f56b06c9fd13a`.
  All 2,581 export names and kinds remain; zero imports. Check and lint
  passed, as did 1,785 native tests.
- Bun: 2,949 passed across 360 files in nine batches of 40, with one
  `systemd-analyze` test skipped on macOS. The 66 runtime tests passed.
  Single-process attempts hit disk pressure and a child exit before provider
  acceptance. The ledger suite passed in isolation and in the batched run.
- Workers: 2,081 tests across 220 files, counted once after reruns. The
  first run passed 2,076. After repairing the delivery fixture, passive
  automation lookup and offline collector alias handling, both affected
  12-file batches passed (158 and 120 tests). This aggregate spans builds;
  the entire Workers suite was not repeated after the final rebuild.
  The first run logged four connection losses and a simulated receipt failure.
- Typecheck, configuration, UI, client bundle, provider-egress preflight,
  embedded Slack, portable package and boundary checks, both local conformance
  smoke profiles and quality passed. Relative to main, the lint baseline fell
  from 847 to 627 identities, strict diagnostics from 186 to 127, and 40-token
  duplication from 48 clones / 405 lines to 27 / 235. The vendor telemetry
  census is advisory; all eight required spans and 38 lifecycle events passed.

### Remaining boundaries

Newer main policy still in TypeScript includes consent and credential scope,
delegation and recovery ownership, quota refusals, pricing and compensated
totals, browser restrictions, local cancellation, review-evidence redaction,
patch byte counts, exact edits, publication confirmations and single-dispatch
settlement. Keep these checks in force until their Blood contracts and fixtures
cover the same cases. Portable discovery reads the Blood decision tables and
the host adapters. Registration coverage does not qualify execution: all 54
workflows remain blocked on both evidence profiles.

The Stow pin remains 0.4.4. Earlier disposable AMD64 and ARM64 results do not
qualify a deployed store, a release candidate, or a live conversion. No
deployment or store migration is part of this merge.

## Layout

| Path | Contents |
| --- | --- |
| `blood/workspace.blood` | Links the backend to the pinned [CHS encoding subset](../blood/vendor/encoding/README.md) for offline builds |
| `blood/backend/package.blood` | Blood package `aboiteau_backend`, entry `aboiteau.backend.main`, FFI symbol allowance for `@export` |
| `blood/backend/abi.blood` | Shared ABI helpers: copy text to an output slice, decode UTF-8/JSON inputs, UTF-16 length |
| `blood/backend/<domain>.blood` | Domain logic as plain Blood functions plus `@export("name")` ABI wrappers |
| `blood/backend/*_tests.blood` | Blood test suites pinning the ported behaviour |
| `blood/backend/aboiteau_backend.wasm` | Built cdylib, committed so typecheck/tests/deploys work without Blood installed |
| `scripts/build-blood.ts` | `bun run build:blood`: compiles the package and writes the committed wasm |
| `scripts/lib/inline-wasm.ts` | Inlines the emitted wasm asset as a `data:` URL for bundlers that embed one JS string (provider-egress probe, packaged workspace host) |
| `src/blood/backend.ts` | Typed portal: exposes one synchronous method per Blood export, composed from the API modules below |
| `src/blood/api-base.ts` | Base, budget, lease, queue, usage, GitHub review and publication-receipt methods |
| `src/blood/api-alert-scheduling.ts` | Scheduled-alert constants, source-failure/partial log descriptors, check request and escalation/failure-log plan methods |
| `src/blood/wasm-alert-scheduling.ts` | Wasm export signatures for scheduled-alert decision methods |
| `src/blood/api-automation-timing.ts` | Automation-timing cron normalization, cadence, same-schedule, saved-rule plan and preview plan/projection methods |
| `src/blood/wasm-automation-timing.ts` | Wasm export signatures for automation-timing decision methods |
| `src/blood/api-grants.ts` | Native-check grant and admission decision methods |
| `src/blood/api-policy.ts` | Policy, Slack, memory, repository-inspection, automation and Slack-command methods |
| `src/blood/api-work.ts` | Workspace patch/profile/revision/check and conversation-state methods |
| `src/blood/api-turns.ts` | Work-turn links, objective evidence, publication, settings, tenancy, forms, permissions, review evidence, recovery, commit, runtime upgrade and turn methods |
| `src/blood/api-turn-replies.ts` | Turn receipt, queue projection, cancel, status-projection, passive-route and transfer-source decision methods |
| `src/blood/api-turn-retry.ts` | Same-turn retry active/resume/gate/schedule/delivery decision methods |
| `src/blood/api-event-stream.ts` | Conversation event-stream constants, cursor/open/response, enqueue/post/drop, heartbeat and reschedule decision methods |
| `src/blood/wasm-event-stream.ts` | Wasm export signatures for conversation event-stream decision methods |
| `src/blood/api-ticket-intake-work.ts` | Ticket-intake path, request/method/query, storage key, receipt/lookup/prior, binding gate and enqueue decision methods |
| `src/blood/wasm-ticket-intake-work.ts` | Wasm export signatures for ticket-intake admission decision methods |
| `src/blood/api-harness-feedback-intake.ts` | Harness-feedback intake constants, availability/method gates, invalid-report, storage key, prior/quota claim and write-outcome decision methods |
| `src/blood/wasm-harness-feedback-intake.ts` | Wasm export signatures for harness-feedback intake decision methods |
| `src/blood/api-conversation-turn-observation.ts` | Conversation turn-observation active/fresh/expectation, skip/busy/resume, stale/settlement/timeout, poll/cadence, branch and stop-observation methods |
| `src/blood/api-budget-reservations.ts` | Conversation budget-reservation acquire plan/response/saved, dispatch plan/observation and release plan/response decision methods |
| `src/blood/api-accounting-cutover.ts` | Conversation accounting-cutover proof check, durable-log state machine, inspection, preview build/plan/response, apply ledger/plan/response and error-response decision methods |
| `src/blood/api-conversation-runtime-upgrades.ts` | Conversation runtime-upgrade pending lookup, live/resume gates, plan blockers, snapshot/plan payloads, proof gates, apply/receipt decisions, fixed error envelopes and checkpoint gate methods |
| `src/blood/api-conversation-runtime.ts` | Conversation runtime constants, state transition plans, confirmed-stop/inactivity decisions, start/stop lifecycle plans, port/network/warm-control gates, readiness retry plans and exact error projections |
| `src/blood/api-runtime-gate.ts` | Runtime use/exclusive gate transition decisions and ordered waiter-admission plan methods |
| `src/blood/api-delivery-controls.ts` | Conversation delivery-control schedule, steer, stop/interrupt, queue, cancel, deferred-claim/record and stop-message decision methods |
| `src/blood/api-conversation-lease.ts` | Conversation-side lease constants, status, ensure/renew/maintain gates, release plans, acknowledgement and acquire/release effect decision methods |
| `src/blood/api-lease-renewal.ts` | Lease-renewal step plan method resolving adopt/release-unused/maintain branches and lazy port-query requests |
| `src/blood/wasm-lease-renewal.ts` | Wasm export signature for the lease-renewal plan decision method |
| `src/blood/api-conversation-admissions.ts` | Conversation admission enqueue/branch/notice/retry/wake/revision decision methods and shared decoded-JSON call helper |
| `src/blood/api-conversation-admission-runtime.ts` | Conversation admission claim/drain/session/dispatch/accept/resume/start-run decision methods |
| `src/blood/api-workspace-checks.ts` | Immutable workspace-check constants/keys, turn-owner and binding gates, public request and freshness plans, upload/stream/setup/embedded/export/route/error/review evidence decision methods |
| `src/blood/api-workspace-check-registration.ts` | Workspace-check registration GitHub settings scope gate, offline setup pin projection, registry request plan, Slack notify skip/post plan and response acknowledgement decision methods |
| `src/blood/api-workspace-check-collector.ts` | Workspace-check collector config/owner/route/gate/plan decision methods |
| `src/blood/api-workspace-access.ts` | Workspace-access constants, validation, route/method/auth/scope gates, catalog/lookup/request-access/migration replies, prompt/stage/verified/expired/remembered record plans and observe/continue/resume/expire decision methods |
| `src/blood/api-workspace-access-ingress.ts` | Workspace-access ingress action classification, payload/button-target and signed-actor validation, channel ownership, link refusal/path/message projections, connect page HTML/header rendering, submission content-type/body validation/normalization, connect-route precedence, forward-submission response plan and ordered payload methods |
| `src/blood/wasm-workspace-access-ingress.ts` | Wasm export signatures for workspace-access ingress decision methods |
| `src/blood/api-workspace-review.ts` | Workspace-review route/plan, comparison/result/check, selection, binding/checkpoint, setup-report, restore, Slack-fencing and check-status decision methods |
| `src/blood/api-workspace-revision.ts` | Conversation workspace-revision submit/session/receipt decision plans and binding/checkout/remote verification gates |
| `src/blood/api-workspace-publish.ts` | Workspace-publish route/reply, binding/access/selection, review projection, start/resume/reconcile/stage, push-result/confirm, receipt and evidence decision methods |
| `src/blood/api-workspace-repository-route.ts` | Workspace repository-route route/method, selection/preflight/default/selection, stored-metadata/tombstone/snapshot, fresh-gate and reply decision methods |
| `src/blood/api-workspace-team-store.ts` | Workspace team constants/names/actions, delegation/email/expiry rules, exact bodies, authority and view projection, invite/cancel/update/commit/join/manage plans, directory routing/gates/dispatch and hint-index decision methods |
| `src/blood/api-repository-import.ts` | Repository-import constants, response status/parse/scope classification, scope/token gates, stored binding/identity and receipt gates, request plan, revision input/id/verification and persist-gate decision methods |
| `src/blood/api-repository-inspection.ts` | Repository-inspection conversation constants, upgrade/owner/request/apply/client/redirect gates, active-grant/grant plans, reply/ack/result plans and reply-gate decision methods |
| `src/blood/api-opencode-device.ts` | OpenCode device credential recognition, renewal plan/request, response gate, token normalization and apply decisions |
| `src/blood/api-work-run-transfer-store.ts` | Work-run transfer store constants, reply byte gate, row projection, email normalization, recipient offer eligibility and claimed-owner decision methods |
| `src/blood/api-workspace-project-setup-routes.ts` | Workspace project setup route method/config gates, intent body validation/projection, approval-change comparison, report/intent/time gates and error-plan decision methods |
| `src/blood/wasm-workspace-project-setup-routes.ts` | Wasm export signatures for workspace project setup route decision methods |
| `src/blood/api-workspace-file-tools.ts` | Workspace file-tool names/gate, grants, read/edit/head/observe validation, canonical intent/handle/ledger-key, claim/save and receipt/result/response plans, registration descriptors and dispatch decision methods |
| `src/blood/api-message-pipeline.ts` | HTTP message-pipeline intake/validation, maintenance gate order, delivery branch/settlement, duplicate/queue/admit/replay decisions, dispatch/session-failure effect plans, turn-record creation and accepted/refused/duplicate/unknown response projections |
| `src/blood/wasm-message-pipeline.ts` | Wasm export signatures for message-pipeline decision methods |
| `src/blood/api-checkpoints.ts` | Checkpoint prefix/part-key/request plans, quiescence/crypto/decrypt gates, latest manifest/recorded/legacy selection and missing-error plans, split manifest/object/stream validation, prune plans, upload mode/metadata/head gates, require-part/legacy/state/workspace response gates, publication manifest/patch, retry/capture effect plans and telemetry/timing decision methods |
| `src/blood/api-archive-keys.ts` | Archive-key ring master-secret ordering/dedupe, configured-ring gate and identity-selection plan methods |
| `src/blood/api-source-checkpoint.ts` | Source-checkpoint path/route/request plans, matching-source/status projections, capture/download/verification gates, failure classification and download error/header decision methods |
| `src/blood/api-workspace-source-checkpoint.ts` | Source-recovery constants/label tables, restore-failure record parse/build/detail/display, restore-result proof validation, short-commit and checkpoint-failure display decision methods |
| `src/blood/api-branch-receipt.ts` | Branch-receipt single-snapshot projection method |
| `src/blood/api-workspace-preflight.ts` | Workspace-preflight validation envelope and report projection method |
| `src/blood/api-workspace-preflight-route.ts` | Workspace-preflight route method/gate, control descriptor, response parse/classification, report validation plan and failure-reply decision methods |
| `src/blood/api-provider-onboarding.ts` | Provider-onboarding credential/status/debug/route/proxy/response/failure decision methods |
| `src/blood/api-turn-execution.ts` | Turn-execution constants, stream event/state/end and pump gates, stalled settlement/pause/close plans, completion/settlement/outcome/report/telemetry plans, permission notification and Slack question prepare/post/retry/announce decision methods |
| `src/blood/wasm-turn-execution.ts` | Wasm export signatures for turn-execution decision methods |
| `src/blood/api-turn-native-check.ts` | Turn-native-check identity/owner/command gates, observation/publication/start result projections and wait decisions |
| `src/blood/api-native-check-registration.ts` | Native-check registration gate, ordered maintenance/connect plans, revoke availability/body/result plans and passive route precedence decision methods |
| `src/blood/api-native-check-tools.ts` | OpenCode native-check tool context/identity gates, single-argument and UUID validation and ordered check/writer plugin descriptor/schema plan methods |
| `src/blood/api-conversation-internet.ts` | Conversation Internet key classification, browser-strip, native-support, startup/filter/broker gates, running-policy verify and label-mismatch decision methods |
| `src/blood/api-slack-adapter.ts` | Slack adapter precheck/routing, briefs, prompts, messages, image compatibility, access context, session/turn/patch plans, stop/delivery/permission/final-reply bodies and Slack API retry/result decision methods |
| `src/blood/api-work-run-transfer-route.ts` | Work-run transfer route plan, auth/request/recipient/claim gates, source/snapshot verification, offer match/replay/insert/receipt, owner/result reply and list decision methods |
| `src/blood/wasm-work-run-transfer-route.ts` | Wasm export signatures for work-run transfer route decision methods |
| `src/blood/api-automations.ts` | Conversation automation constants, control routes, scope/verification gates, rule/run validation, receipt projection, delivery/scheduling and status-view decision methods |
| `src/blood/api-control-plane.ts` | Control-plane constants, denial feedback, answer input/plan/error, owner/form/question gates, Slack form gating/selection/validation, permission fallback/owner/live/error/scoped/telemetry, repository-turn, reply-form and observation decision methods |
| `src/blood/api-images.ts` | Conversation image-selection instance profiles, settings projection, canary/fresh-routing, start gate/plan, snapshot/broker/resume gates, storage-entry and state freshness validation, prepare/load plans, snapshot clear/capture decision methods |
| `src/blood/api-readiness.ts` | Conversation readiness constants, source/restore failure plans, busy/changes/restart/fast-path/configure/start/proof/upgrade gates, provider settings/isolation/credential-sync plans and log projections |
| `src/blood/api-startup-context.ts` | Startup queued-source selection, turn-fact observation gate/projection and metadata assembly decision methods |
| `src/blood/api-provider-repair.ts` | Provider credential repair constants, canonical stable JSON, key/request/repair validation, selection/source/prior matching, preview plan, eligibility/checkpoint/history/capsule/rotation/activation gates and exact route/reply/error plans |
| `src/blood/wasm-provider-repair.ts` | Wasm export signatures for provider credential repair decision methods |
| `src/blood/wasm-workspace-checks.ts` | Wasm export signatures for workspace-check decision methods |
| `src/blood/wasm-workspace-check-registration.ts` | Wasm export signatures for workspace-check registration decision methods |
| `src/blood/wasm-workspace-check-stream.ts` | Wasm export signatures for workspace-check stream framing decision methods |
| `src/blood/api-github-review-runner.ts` | GitHub review runner constants, wake, process/config, currency, reserve, dispatch, finish, settlement and recovery decision methods |
| `src/blood/wasm-github-review-runner.ts` | Wasm export signatures for GitHub review runner decision methods |
| `src/blood/api-github-review-report.ts` | GitHub review report constants, brief/precheck, reviewer selection, source/recheck/admission, request/failure and parse decision methods |
| `src/blood/wasm-github-review-report.ts` | Wasm export signatures for GitHub review report decision methods |
| `src/blood/api-github-review-webhook.ts` | GitHub review webhook constants, path/secret/route/signature/content-type/request/delivery and forward-status decision methods |
| `src/blood/wasm-github-review-webhook.ts` | Wasm export signatures for GitHub review webhook decision methods |
| `src/blood/api-alert-aggregation.ts` | Alert-aggregation constants, source-limit decision/message, response-error formatting, source-values validation, legacy fallback projection, concurrency clamp and strict read aggregation decision methods |
| `src/blood/wasm-alert-aggregation.ts` | Wasm export signatures for alert source-aggregation decision methods |
| `src/blood/wasm-readiness.ts` | Wasm export signatures for conversation readiness decision methods |
| `src/blood/wasm-startup-context.ts` | Wasm export signatures for startup-context decision methods |
| `src/blood/wasm-workspace-check-collector.ts` | Wasm export signatures for workspace-check collector decision methods |
| `src/blood/wasm-checkpoints.ts` | Wasm export signatures for checkpoint decision methods |
| `src/blood/wasm-archive-keys.ts` | Wasm export signatures for archive-key ring decision methods |
| `src/blood/wasm-source-checkpoint.ts` | Wasm export signatures for source-checkpoint decision methods |
| `src/blood/api-reconciliation.ts` | Operator-reconciliation live/build/authority/review gates, observed-actual selection, draft base/body, same-review, apply/retirement/ack/clear plan and reply decision methods |
| `src/blood/wasm-reconciliation.ts` | Wasm export signatures for operator-reconciliation decision methods |
| `src/blood/wasm-workspace-source-checkpoint.ts` | Wasm export signatures for source-recovery and checkpoint-display decision methods |
| `src/blood/wasm-branch-receipt.ts` | Wasm export signature for branch-receipt projection |
| `src/blood/wasm-workspace-repository-route.ts` | Wasm export signatures for workspace repository-route decision methods |
| `src/blood/wasm-repository-import.ts` | Wasm export signatures for repository-import decision methods |
| `src/blood/wasm-repository-inspection.ts` | Wasm export signatures for repository-inspection conversation decision methods |
| `src/blood/wasm-opencode-device.ts` | Wasm export signatures for OpenCode device credential decision methods |
| `src/blood/wasm-work-run-transfer-store.ts` | Wasm export signatures for work-run transfer store decision methods |
| `src/blood/wasm-workspace-preflight.ts` | Wasm export signature for workspace-preflight validation and projection |
| `src/blood/wasm-workspace-preflight-route.ts` | Wasm export signatures for workspace-preflight route decision methods |
| `src/blood/wasm-provider-onboarding.ts` | Wasm export signatures for provider-onboarding decision methods |
| `src/blood/wasm-agent-providers.ts` | Wasm export signatures for provider-account decision methods |
| `src/blood/wasm-turn-native-check.ts` | Wasm export signatures for turn-native-check decision methods |
| `src/blood/wasm-native-check-registration.ts` | Wasm export signatures for native-check registration decision methods |
| `src/blood/wasm-native-check-tools.ts` | Wasm export signatures for OpenCode native-check tool decision methods |
| `src/blood/wasm-conversation-internet.ts` | Wasm export signatures for conversation Internet start/change decision methods |
| `src/blood/wasm-workspace-access.ts` | Wasm export signatures for workspace-access decision methods |
| `src/blood/wasm-workspace-access-root.ts` | Wasm export signatures for repo-root workspace-access catalog and status decision methods |
| `src/blood/wasm-slack-adapter.ts` | Wasm export signatures for Slack adapter decision methods |
| `src/blood/wasm-automations.ts` | Wasm export signatures for conversation automation decision methods |
| `src/blood/api-webhook-settings.ts` | Webhook-settings field mapping, strict edit validation, fence/owner/version/action gates, preview, view and post-credential apply decision methods |
| `src/blood/wasm-webhook-settings.ts` | Wasm export signatures for webhook-settings decision methods |
| `src/blood/wasm-control-plane.ts` | Wasm export signatures for conversation control-plane decision methods |
| `src/blood/wasm-images.ts` | Wasm export signatures for conversation image-selection decision methods |
| `src/blood/api-memory-shadow.ts` | Shadow-memory constants, deployment configuration, ordered record projection, list normalization and append-plan decision methods |
| `src/blood/wasm-memory-shadow.ts` | Wasm export signatures for shadow-memory review decision methods |
| `src/blood/api-memory-port.ts` | Memory-port constants, context URL/projection, ordered remember/forget bodies, write-outcome and prompt-block decision methods |
| `src/blood/wasm-memory-port.ts` | Wasm export signatures for memory-port request and projection decisions |
| `src/blood/stored-json.ts` | Shared stored-record undefined-marker decoding, decoded/boolean/flag JSON-call helpers reused by admissions and workspace APIs |
| `src/blood/wasm-exports.ts` | Composed `BloodExports` interface over the per-domain wasm export signature modules |
| `src/blood/runtime.ts` | Wasm loading/instantiation, scratch buffers, ABI call helpers, refusal error; re-exports `BloodExports` |
| `src/blood/api-agent-tools.ts` | Typed portal methods for agent tools decisions |
| `src/blood/api-github-review-automation.ts` | Typed portal methods for github review automation decisions |
| `src/blood/api-github-review-journal.ts` | Typed portal methods for github review journal decisions |
| `src/blood/api-webhook-delivery.ts` | Typed portal methods for webhook delivery decisions |
| `src/blood/api-workspace-check-dispatcher.ts` | Typed portal methods for workspace check dispatcher decisions |
| `src/blood/api-workspace-check-source.ts` | Typed portal methods for workspace check source decisions |
| `src/blood/api-workspace-check-stream.ts` | Typed portal methods for workspace check stream decisions |
| `src/blood/api-workspace-lifecycle.ts` | Typed portal methods for workspace lifecycle decisions |
| `src/blood/api-workspace-offline-setup-report-store.ts` | Typed portal methods for workspace offline setup report store decisions |
| `src/blood/api-workspace-offline-setup-reports.ts` | Typed portal methods for workspace offline setup reports decisions |
| `src/blood/api-workspace-project-setup-report-store.ts` | Typed portal methods for workspace project setup report store decisions |
| `src/blood/api-workspace-project-setup-source.ts` | Typed portal methods for workspace project setup source decisions |
| `src/blood/api-workspace-project-setup.ts` | Typed portal methods for workspace project setup profile/inputs decisions |
| `src/blood/api-workspace-sync.ts` | Typed portal methods for workspace sync decisions |
| `src/blood/wasm-accounting-cutover.ts` | Wasm export signatures for accounting cutover methods |
| `src/blood/wasm-agent-tools.ts` | Wasm export signatures for agent tools methods |
| `src/blood/wasm-budget-reservations.ts` | Wasm export signatures for budget reservations methods |
| `src/blood/wasm-conversation-admissions.ts` | Wasm export signatures for conversation admissions methods |
| `src/blood/wasm-conversation-lease.ts` | Wasm export signatures for conversation lease methods |
| `src/blood/wasm-conversation-runtime-upgrades.ts` | Wasm export signatures for conversation runtime upgrades methods |
| `src/blood/wasm-conversation-runtime.ts` | Wasm export signatures for conversation runtime decisions |
| `src/blood/wasm-runtime-gate.ts` | Wasm export signatures for runtime use/exclusive gate decisions |
| `src/blood/wasm-conversation-turn-observation.ts` | Wasm export signatures for conversation turn observation methods |
| `src/blood/wasm-delivery-controls.ts` | Wasm export signatures for delivery controls methods |
| `src/blood/wasm-github-review-automation.ts` | Wasm export signatures for github review automation methods |
| `src/blood/wasm-github-review-journal.ts` | Wasm export signatures for github review journal methods |
| `src/blood/wasm-webhook-delivery.ts` | Wasm export signatures for webhook delivery methods |
| `src/blood/wasm-workspace-check-dispatcher.ts` | Wasm export signatures for workspace check dispatcher methods |
| `src/blood/wasm-workspace-check-source.ts` | Wasm export signatures for workspace check source methods |
| `src/blood/wasm-workspace-file-tools.ts` | Wasm export signatures for workspace file tools methods |
| `src/blood/wasm-workspace-offline-setup-report-store.ts` | Wasm export signatures for workspace offline setup report store methods |
| `src/blood/wasm-workspace-offline-setup-reports.ts` | Wasm export signatures for workspace offline setup reports methods |
| `src/blood/wasm-workspace-project-setup-report-store.ts` | Wasm export signatures for workspace project setup report store methods |
| `src/blood/wasm-workspace-project-setup-source.ts` | Wasm export signatures for workspace project setup source methods |
| `src/blood/wasm-workspace-project-setup.ts` | Wasm export signatures for workspace project setup profile/inputs methods |
| `src/blood/wasm-workspace-publish.ts` | Wasm export signatures for workspace publish methods |
| `src/blood/wasm-workspace-review.ts` | Wasm export signatures for workspace review methods |
| `src/blood/wasm-workspace-revision.ts` | Wasm export signatures for conversation workspace-revision decision methods |
| `src/blood/api-recycle-route.ts` | Recycle-route ordered lock/usage gate plan, outcome precedence, failure strings/status codes and JSON body field order decision methods |
| `src/blood/wasm-recycle-route.ts` | Wasm export signature for recycle-route decisions |
| `src/blood/types.ts` | JSON result/query interfaces crossed by the portal |
| `src/blood/api-agent-providers.ts` | Provider-account fetch/browse/queue/page/projection/load/handle/read/connect/OAuth/poll/status/commit decision methods |
| `src/blood/api-conversation-telemetry.ts` | Conversation lifecycle telemetry plan and trace-id validation methods |
| `src/blood/api-conversation-jobs.ts` | Conversation-job schedule validation/plan and dispatch-plan decision methods |
| `src/blood/wasm-conversation-jobs.ts` | Wasm export signatures for conversation-job decision methods |
| `src/blood/api-runtime-access.ts` | Runtime-access warm identity gate and prepared-port currency match decision methods |
| `src/blood/wasm-runtime-access.ts` | Wasm export signatures for runtime-access decisions |
| `src/blood/api-session-host.ts` | Session-host wiring/availability, ordered prepare/submit effects, native prompt payload and receipt acknowledgement decision methods |
| `src/blood/wasm-session-host.ts` | Wasm export signatures for session-host routing, payload and receipt decision methods |
| `src/blood/wasm-workspace-team-store.ts` | Wasm export signatures for workspace team-store decision methods |
| `src/blood/api-github-workflow-runs.ts` | GitHub workflow-runs constants, request plan, repository identity gate and result projection decision methods |
| `src/blood/wasm-github-workflow-runs.ts` | Wasm export signatures for GitHub workflow-runs decision methods |
| `src/blood/api-workspace-access-root.ts` | Repo-root workspace-access constants/patterns, Slack-extension field order, provider/connection catalog validation, status resolution, Slack link selection, key validation, status fetch/outcome/body redaction-projection-size gate decision methods |
| `src/blood/api-alert-delivery.ts` | Alert delivery constants, escalation classification, route guard/fallback and payload authorization/text/body decision methods |
| `src/blood/wasm-alert-delivery.ts` | Wasm export signatures for alert-delivery decision methods |
| `src/blood/api-slack-commands.ts` | Slack command routing, setup/model/session/status/memory/form decision methods |
| `src/blood/wasm-slack-commands.ts` | Wasm export signatures for Slack command decision methods |
| `src/blood/api-github-review-preview.ts` | GitHub review preview validation, trigger selection and replies (typed portal) |
| `src/blood/wasm-github-review-preview.ts` | GitHub review preview validation, trigger selection and replies (Wasm signatures) |
| `src/blood/api-github-review-source.ts` | GitHub review source validation and projection (typed portal) |
| `src/blood/wasm-github-review-source.ts` | GitHub review source validation and projection (Wasm signatures) |
| `src/blood/api-harness-feedback-work.ts` | Harness feedback admission, verification and receipts (typed portal) |
| `src/blood/wasm-harness-feedback-work.ts` | Harness feedback admission, verification and receipts (Wasm signatures) |
| `src/blood/api-workspace-github-ci.ts` | Workspace GitHub CI refresh and observation plans (typed portal) |
| `src/blood/wasm-workspace-github-ci.ts` | Workspace GitHub CI refresh and observation plans (Wasm signatures) |
| `src/blood/wasm-conversation-telemetry.ts` | Conversation lifecycle spans and trace IDs (Wasm signatures) |
| `src/blood/api-slack-ingress.ts` | Slack ingress gates, event routing and acknowledgement plans (typed portal) |
| `src/blood/wasm-slack-ingress.ts` | Slack ingress gates, event routing and acknowledgement plans (Wasm signatures) |
| `src/blood/api-automation-webhook-route.ts` | Automation webhook scope, forwarding and response plans (typed portal) |
| `src/blood/wasm-automation-webhook-route.ts` | Automation webhook scope, forwarding and response plans (Wasm signatures) |
| `src/blood/api-slack-intake.ts` | Slack intake mailbox admission, deduplication and status (typed portal) |
| `src/blood/wasm-slack-intake.ts` | Slack intake mailbox admission, deduplication and status (Wasm signatures) |
| `src/blood/api-ticket-intake.ts` | GitHub ticket delivery and record parsing, repository normalization, receipt key and triage rendering |
| `src/blood/wasm-ticket-intake.ts` | Wasm signatures for ticket parsing and rendering |
| `src/blood/api-slack-workspace-review.ts` | Review command and check formatting, publication evidence and output limits (typed portal) |
| `src/blood/wasm-slack-workspace-review.ts` | Review command and check formatting, publication evidence and output limits (Wasm signatures) |
| `src/blood/api-slack-interactivity.ts` | Button routing, permission and form dispatch, feedback (typed portal) |
| `src/blood/wasm-slack-interactivity.ts` | Button routing, permission and form dispatch, feedback (Wasm signatures) |
| `src/blood/api-slack-access.ts` | Tenant, actor and policy gates (typed portal) |
| `src/blood/wasm-slack-access.ts` | Tenant, actor and policy gates (Wasm signatures) |
| `src/blood/api-slack-destination.ts` | Destination validation, scope matching and thread URLs (typed portal) |
| `src/blood/wasm-slack-destination.ts` | Destination validation, scope matching and thread URLs (Wasm signatures) |
| `src/blood/api-slack-policy-store.ts` | Policy validation, operator views, direct message rules and freshness (typed portal) |
| `src/blood/wasm-slack-policy-store.ts` | Policy validation, operator views, direct message rules and freshness (Wasm signatures) |
| `src/blood/api-automation-schedule.ts` | Calendar search, occurrence and catch-up decisions (typed portal) |
| `src/blood/wasm-automation-schedule.ts` | Calendar search, occurrence and catch-up decisions (Wasm signatures) |
| `src/blood/api-agent-automations.ts` | Cursor, registry, summary and provisional cleanup gates (typed portal) |
| `src/blood/wasm-agent-automations.ts` | Cursor, registry, summary and provisional cleanup gates (Wasm signatures) |
| `src/blood/api-workspace-team-route.ts` | Team operations, discovery, selection and bootstrap gates (typed portal) |
| `src/blood/wasm-workspace-team-route.ts` | Team operations, discovery, selection and bootstrap gates (Wasm signatures) |
| `src/blood/api-workspace-project-setup-ingress.ts` | Collector route, authorization and approval decisions (typed portal) |
| `src/blood/wasm-workspace-project-setup-ingress.ts` | Collector route, authorization and approval decisions (Wasm signatures) |
| `src/blood/api-agent-preferences.ts` | Scope, snapshot, revision, patch, error and version plans (typed portal) |
| `src/blood/api-agent-name-route.ts` | Session, ownership, operation and rename gates (typed portal) |
| `src/blood/wasm-agent-name-route.ts` | Session, ownership, operation and rename gates (Wasm signatures) |
| `src/blood/api-agent-internet-route.ts` | Operator method, tenant, revision and write plans (typed portal) |
| `src/blood/api-agent-name-suggestion.ts` | Suggestion availability, quota, completion and payload decisions (typed portal) |
| `src/blood/wasm-agent-name-suggestion.ts` | Suggestion availability, quota, completion and payload decisions (Wasm signatures) |
| `src/blood/api-agent-provider-route.ts` | Provider command routing, submissions and live model approval (typed portal) |
| `src/blood/wasm-agent-provider-route.ts` | Provider command routing, submissions and live model approval (Wasm signatures) |
| `src/blood/api-agent-access-grant.ts` | Browser grant validation, revision, invalidation and receipt plans (typed portal) |
| `src/blood/wasm-agent-access-grant.ts` | Browser grant validation, revision, invalidation and receipt plans (Wasm signatures) |
| `src/blood/api-agent-access-store.ts` | Session choice validation, scope conflicts and binding checks (typed portal) |
| `src/blood/wasm-agent-access-store.ts` | Session choice validation, scope conflicts and binding checks (Wasm signatures) |
| `src/blood/api-agent-provider-store.ts` | Revision checks, tombstones, projection and reconciliation order (typed portal) |
| `src/blood/wasm-agent-provider-store.ts` | Revision checks, tombstones, projection and reconciliation order (Wasm signatures) |
| `src/blood/api-browser-agent-access.ts` | Session projection, tenant constraint and scope checks (typed portal) |
| `src/blood/wasm-browser-agent-access.ts` | Session projection, tenant constraint and scope checks (Wasm signatures) |
| `src/blood/api-agent-access.ts` | Home and delegated selection, discovery and switching (typed portal) |
| `src/blood/wasm-agent-access.ts` | Home and delegated selection, discovery and switching (Wasm signatures) |
| `src/blood/api-identity-health.ts` | Health configuration and ordered schema probes (typed portal) |
| `src/blood/wasm-identity-health.ts` | Health configuration and ordered schema probes (Wasm signatures) |
| `src/blood/api-browser-work-scope.ts` | Browser route authorization, registry filtering and response plans (typed portal) |
| `src/blood/wasm-browser-work-scope.ts` | Browser route authorization, registry filtering and response plans (Wasm signatures) |
| `src/blood/api-auth-config.ts` | Ordered public configuration checks and method responses (typed portal) |
| `src/blood/api-conversation-registry.ts` | Registry actions, branch retention, order and public fields (typed portal) |
| `src/blood/wasm-conversation-registry.ts` | Registry actions, branch retention, order and public fields (Wasm signatures) |
| `src/blood/api-auth-email.ts` | Email signup, reset and verification plans (typed portal) |
| `src/blood/wasm-auth-email.ts` | Email signup, reset and verification plans (Wasm signatures) |
| `src/blood/api-tenant-provisioning.ts` | Default agent IDs, display names and tenant repair (typed portal) |
| `src/blood/wasm-tenant-provisioning.ts` | Default agent IDs, display names and tenant repair (Wasm signatures) |
| `src/blood/api-secret-fields.ts` | Vault key grammar, answer validation and write order (typed portal) |
| `src/blood/api-auth-session.ts` | Session binding, lifetime, authorization and CSRF gates (typed portal) |
| `src/blood/wasm-auth-session.ts` | Session binding, lifetime, authorization and CSRF gates (Wasm signatures) |
| `src/blood/api-auth-slack.ts` | Slack sign-in, redirects and ordered callback decisions (typed portal) |
| `src/blood/wasm-auth-slack.ts` | Slack sign-in, redirects and ordered callback decisions (Wasm signatures) |
| `src/blood/api-auth-factory.ts` | Session and password policy, rate limits and auth construction (typed portal) |
| `src/blood/wasm-auth-factory.ts` | Session and password policy, rate limits and auth construction (Wasm signatures) |
| `src/blood/api-vault-access.ts` | Vault status, refusal and response fields (typed portal) |
| `src/blood/wasm-vault-access.ts` | Vault status, refusal and response fields (Wasm signatures) |
| `src/blood/api-vault-records.ts` | Legacy key conversion, migration ordering and read guards (typed portal) |
| `src/blood/wasm-vault-records.ts` | Legacy key conversion, migration ordering and read guards (Wasm signatures) |
| `src/blood/api-workspace-credential-vault.ts` | Workspace credential ownership, target resolution and verified writes (typed portal) |
| `src/blood/wasm-workspace-credential-vault.ts` | Workspace credential ownership, target resolution and verified writes (Wasm signatures) |
| `src/blood/api-worker-routes.ts` | Route parsing and cancellation classification (typed portal) |
| `src/blood/wasm-worker-routes.ts` | Route parsing and cancellation classification (Wasm signatures) |
| `src/blood/api-channel-model.ts` | Provider completion validation, accounting and outcome (typed portal) |
| `src/blood/api-browser-attachment.ts` | Attachment configuration, discovery and retries (typed portal) |
| `src/blood/api-provider-keys.ts` | Key eligibility, quota, admissions and operation order (typed portal) |
| `src/blood/wasm-provider-keys.ts` | Key eligibility, quota, admissions and operation order (Wasm signatures) |
| `src/blood/api-browser-host.ts` | Browser container defaults, validation and command templates (typed portal) |
| `src/blood/api-browser-tunnel.ts` | Tunnel configuration, startup ordering and failure handling (typed portal) |
| `src/blood/api-tenancy-admin.ts` | Operator routes, refusals and tenant, agent and channel projections (typed portal) |
| `src/blood/api-channel-routes.ts` | Endpoint, response action, polling, MIME, limit and failure policy (typed portal) |
| `src/blood/api-channel-jobs.ts` | Command and alarm lifecycle, recovery, settlement and polling (typed portal) |
| `src/blood/api-provider-broker.ts` | Eligibility, proof expiry, grant and admission order (typed portal) |
| `src/blood/api-provider-agent.ts` | Agent lifecycle and observation policy (typed portal) |
| `src/blood/api-mcp.ts` | Connector gate, routes, polling and result fields (typed portal) |
| `src/blood/api-branch-mcp.ts` | Branch tool routes, result projection and errors (typed portal) |
| `src/blood/api-credential-broker.ts` | Operation matching, request limits, target and response checks (typed portal) |
| `src/blood/api-runtime-quiescence.ts` | Evidence checks, proof fields and deadline bounds (typed portal) |
| `src/blood/api-provider-egress.ts` | Proxy grant, request limits, authorization and response policy (typed portal) |
| `src/blood/api-onboarding.ts` | GitHub verification gates and refusal policy (typed portal) |
| `src/blood/api-objective-plan.ts` | Manifest validation and branch projection (typed portal) |
| `src/blood/api-request-body.ts` | JSON object results and response limits (typed portal) |
| `src/blood/api-objective-authority.ts` | Live budget, availability and refusal precedence (typed portal) |
| `src/blood/api-objective-integration.ts` | Checker identity, candidate freshness and receipt dependencies (typed portal) |
| `src/blood/api-objective-control.ts` | Stored claims, cancellation, recovery and review (typed portal) |
| `src/blood/api-harness-feedback-routes.ts` | Route selection and feedback refusal order (typed portal) |
| `src/blood/wasm-harness-feedback-routes.ts` | Route selection and feedback refusal order (Wasm signatures) |
| `src/blood/api-repository-broker-calls.ts` | Claim, dispatch and recovery decisions (typed portal) |
| `src/blood/api-settings-sources.ts` | Operator reconciliation inventory and amount validation (typed portal) |
| `src/blood/wasm-settings-sources.ts` | Operator reconciliation inventory and amount validation (Wasm signatures) |
| `src/blood/api-conversation-route.ts` | Dispatch, preview and request decisions (typed portal) |
| `src/blood/api-settings-budget.ts` | Budget basis and lease decisions (typed portal) |
| `src/blood/wasm-settings-budget.ts` | Budget basis and lease decisions (Wasm signatures) |
| `src/blood/api-settings-retention.ts` | Retention and OAuth deadlines (typed portal) |
| `src/blood/wasm-settings-retention.ts` | Retention and OAuth deadlines (Wasm signatures) |
| `src/blood/wasm-state-holds.ts` | Reservation transitions and dispatch guards (Wasm signatures) |
| `src/blood/api-settings-cutover.ts` | Cutover replay, cancellation and ordered writes (typed portal) |
| `src/blood/wasm-settings-cutover.ts` | Cutover replay, cancellation and ordered writes (Wasm signatures) |
| `src/blood/wasm-module.d.ts` | Ambient `*.wasm` module declaration for TypeScript |

## How the instance loads

The wasm has **zero imports**; it is a self-contained cdylib exporting
`memory`, `__wasm_call_ctors`, `blood_alloc`, `blood_free` and the named
ABI functions.

- **Cloudflare Workers / Vite worker tests**: `import wasmModule from
  "../../blood/backend/aboiteau_backend.wasm"` yields a precompiled
  `WebAssembly.Module` (Workers cannot compile wasm from an ArrayBuffer), so the
  loader uses `await WebAssembly.instantiate(wasmModule, {})`. Module init is
  top-level await; every public backend function stays synchronous afterwards.
- **Bun (unit tests, scripts) and the browser bundle**: the import yields a path
  or URL. `scripts/build-ui.ts` sets `publicPath: "/assets/"` so the UI bundle
  fetches the emitted wasm asset; Bun reads the `file://` path. The loader fetches
  the bytes and calls `WebAssembly.instantiate(bytes, {})`. Bundlers that embed
  one JS string instead of a directory (the provider-egress probe and the packaged
  workspace host) replace the emitted asset reference with a `data:` URL via
  `scripts/lib/inline-wasm.ts`; the loader fetches that URL the same way.

## ABI conventions

| Direction | Convention |
| --- | --- |
| Scalars | `i32` (booleans are `0`/`1`), `f64` for JavaScript numbers, `[u8]` slices as `(ptr, len)` |
| Text in | UTF-8 bytes from `TextEncoder`; malformed UTF-8 is refused, never decoded lossily |
| JSON in | Objects/arrays are `JSON.stringify`-encoded; non-finite numbers are replaced by a marker object so Blood can distinguish them from `null` |
| Text/JSON out | The caller passes a writable slice; Blood returns bytes written. `-1` means "grow the buffer and retry"; other negative codes are domain refusals mapped by the loader |
| Multiple inputs | Written into one contiguous scratch region so growing the input region can never invalidate an earlier pointer |
| Errors | Pure Blood returns an explicit result (detail struct, code or error text). Blood `@export` functions never panic for domain errors; `blood test` also covers trap-free edges |

`src/blood/backend.ts` re-reads `memory.buffer` after every call, so a wasm
`memory.grow` never leaves a stale view. `blood_alloc`/`blood_free` are only used
for the reusable input/output scratch regions.

## Ported modules

Every module below keeps its original TypeScript public API and test suite; the
listed decisions are resolved inside Blood.

| TypeScript module | Blood source | Decision logic in Blood | Stays in TypeScript |
| --- | --- | --- | --- |
| `src/agent-tool-config.ts` | `agent_tool_config.blood` | `https://host[:port]` origin pattern, status-key pattern, branch-key rule, conversation allowlist | token derivation (`node:crypto`) and result object assembly |
| `src/conversation/agent-tools.ts` | `agent_tools.blood` (reusing `issue_triage_report.blood`, `code_chat.blood`, `printable.blood`, `control_plane.blood` and `abi.blood` helpers) | path constants/predicate, method→auth→route dispatch precedence, publish header plan, commit/credential/code-chat request gates (byte bounds, trim/UTF-16/printable text validation and delivery responses), GitHub request header/body descriptors, tree/line-count response validation and base64 line counts, triage request closed-key/repository/issue/ref/triage validation and projected field order, two-pass section verification plans, viewer login and comment upsert selection/URLs, Priority GraphQL plans, issue/option/stored-priority parsing, start/failure/suggest/stored outcome gates, publish binding/token/ref/tree gates and result body field order, code-chat notice rendering | token hashing and bearer wrapper, fetch/container/workspace network I/O, bounded response reading and body cancellation, `AbortSignal` timeouts, logging, `Request`/`Response` construction and orchestration |
| `src/alerts.ts` | `alerts.blood` | counter table and labels, high-water marks, 80% budget threshold, message formatting, severities | types only |
| `src/alert-aggregation.ts` | `alert_aggregation.blood` (reusing `alerts.blood` `format_number`, `abi.blood` JSON/UTF helpers and `conversation_admissions.blood` ordered-object helpers) | source cap/concurrency/legacy-DO constants, fan-out limit decision and exact error message, concurrency default/floor/floor-min clamp, Settings response-error text, `metricsRecord` and `amount` finite-nonnegative validation with exact error precedence and nullish defaults, legacy global-DO nullish fallback projection preserving raw values and property-access throw targets, strict read aggregation summing metrics/spend/budget in agent order with ordered failures, metric first-seen key order, sources, rejected count and global residual | Durable Object fetch/json I/O and catch fallbacks, bounded async fan-out scheduling, tenancy enumeration/dedupe, `AlertSourceLimitError` construction, `Error` message coercion, native property-access TypeError mapping and orchestration |
| `src/archive-policy.ts` | `archive_policy.blood` | plaintext opt-out (`ALLOW_PLAINTEXT_ARCHIVES=1` and no master key), encryption requirement | environment field reads |
| `src/conversation/archive-keys.ts` | `archive_keys.blood` (reusing `abi.blood` `trim_js`/JSON helpers) | active-first ordering and deduplication of temporary identifiers, configured-ring empty error, identity selection order/ambiguity/unknown-id error precedence | secret CSV splitting, JS trimming, temporary identifiers, key fingerprints and derivation via WebCrypto/vault, error-class throwing and async ring orchestration |
| `src/automation-cron.ts` | `automation_cron.blood` | five-field parser, names, ranges, lists, steps, weekday 7→0, traditional day OR, description, minute expansion, bit masks and mask matching | `Date.getUTC*` extraction |
| `src/automation-timing.ts` | `automation_timing.blood` (reusing `automation_cron.blood` `cron_parse`, `conversation_admissions.blood` ordered-object and JS-string helpers, `provider_catalog_cache.blood` number projection and `abi.blood` JSON/trim helpers) | cron text trim/uppercase/space-collapse normalization (including common special-casing expansions), cadence v1/v2 selection and key order, nine-field same-schedule comparison with nullish/default handling, saved-rule plan (unchanged gate, revision increment, effectiveAt reuse/now, ruleID reuse vs generation descriptor, default missed-run policy, cron-next validation gate and exact error), preview rule plan/count, and preview result field order/description/cron error precedence | zod schema declarations/structural validation, Intl schedule planning/validation and cursor computation, `crypto.randomUUID`, planner loop orchestration and error throwing |
| `src/backoff.ts` | `backoff.blood` | JavaScript-Number subset for Retry-After (incl. `0x`/`0o`/`0b`), fallback 1, non-finite/negative refusal, cap | `null` → `""` |
| `src/budget.ts` | `budget.blood` | disabled cap ≤ 0, non-finite handling, ceiling at `spent >= cap`, next UTC-midnight + one-minute slack with past guard | none |
| `src/control-auth.ts` | `control_auth.blood` | length-independent equality, bearer prefix check, lowercase hex encoding | SHA-256 via WebCrypto |
| `src/conversation-key.ts` | `conversation_key.blood` | `tenant:…:agent:…:branch:` rule, percent decoding with strict UTF-8 validation | `KEY_PATTERN` RegExp constant (consumed by web and routes) |
| `src/conversation/failure-policy.ts` | `failure_policy.blood` | case-insensitive terminal/retryable pattern classification, word-boundary tokens, retry-reason whitespace collapse and 240-unit bound, retry delay table, retry status projection | `TurnFailure`/`ConversationState` types |
| `src/conversation/slack-reply-segments.ts` | `slack_reply_segments.blood` | UTF-16 code-unit Markdown segmentation: byte/char limits, line/fence detection, surrogate/CRLF-safe cuts, fence reopening, Slack notification neutralisation, bounded fallback | constants read from Blood; no JS regex or string slicing |
| `src/events.ts` | `events.blood` | slow-subscriber threshold, cursor-based SSE frame construction (`id`, `event`, original JSON `data`) with `JSON.stringify` parity | header-name constant and event types |
| `src/conversation/event-stream.ts` | `event_stream.blood` (reusing `events.blood`, `slack_forms.blood`, `conversation_admissions.blood`, `messages.blood` and `abi.blood` helpers) | Last-Event-ID `Number(header ?? "0") \|\| 0` normalization (hex/binary/octal, whitespace, -0, NaN, Infinity), reset/replay/connected open frame plans and response headers, subscriber membership/slow-queue/post-enqueue/drop plans, heartbeat cancel/keep/push job descriptor, heartbeat frame and pre/post-delivery reschedule plans | EventReplayStore reads, ReadableStream/Response construction, TextEncoder encoding, lifecycle job RPC, Date.now() clocks, subscriber Set membership and async orchestration |
| `src/conversation/ticket-intake-work.ts` | `ticket_intake_work.blood` (reusing `slack_forms.blood`, `conversation_admissions.blood` and `abi.blood` helpers) | Admission path predicate, GET/POST/405 method and safe-integer issue-query precedence, `ticketIntakeTurn:` storage keys, receipt body field order and optional conversation-key omission, lookup/prior replay dedupe, bound-repository Slack/transport gates and queue outcome response plans | URL/body JSON parsing, storage/store reads and writes, transaction/lock orchestration, turn digesting and Response construction |
| `src/conversation/harness-feedback-intake.ts` | `harness_feedback_intake.blood` (reusing `conversation_admissions.blood`, `control_plane.blood`, `slack_forms.blood` and `abi.blood` helpers) | Availability/method/report gates, `harnessFeedbackIssue:` storage keys, prior-state replay/unconfirmed precedence, UTC-day quota selection and threshold with ordered quota+filing put, daily-limit/declined response plans, and created/rejected/unknown write-outcome plans | env/config reads, bounded request-body reading, SHA-256 fingerprinting via WebCrypto, `Date.now()` clock and UTC day serialization, Durable Object storage transactions/reads/writes, GitHub issue I/O, `Response` construction and async orchestration |
| `src/github-review-trigger.ts` | `github_review_trigger.blood` | payload normalisation and validation (repository, IDs, SHA, labels, reviewer exclusivity, state), deterministic match reasons, revalidation ordering, occurrence identity | HMAC signature verification via WebCrypto, typed result projection |
| `src/github-review-webhook.ts` | `github_review_webhook.blood` (reusing `abi.blood` JSON/UTF-16/JS-trim helpers, `conversation_admissions.blood` ordered-object helpers, `conversation_key.blood` `safe_decode_text`, `work_turn_link.blood` `is_conversation_key`, `publication_contract.blood` `is_publication_uuid` with ASCII lowercasing, `workspace_profile.blood` `encode_uri_component` and `github_review_trigger.blood` `parse_review_event`) | body/timeout constants, webhook path construction and validation, secret-plan validation/message composition, canonical route identity decoding, exact signature/content-type header gates, ordered request-gate precedence (method∈405 → route 404 → master 503 → content-type 400 → signature 401), delivery header/body/event normalization and 204/400 precedence, normalized event field order and forward 202/503 status plan | Request/Response, bounded body reading, UTF-8 decoding/JSON.parse, WebCrypto HMAC import/sign, signature verification, TypeError mapping and async orchestration |
| `src/github-review-report.ts` | `github_review_report.blood` (reusing `github_review_trigger.blood` `match_review`, `conversation_admissions.blood` ordered-object helpers, `slack_forms.blood` JS number formatting and `abi.blood` helpers) | brief validation (conversation truthiness, model regex, JS trim and UTF-8 byte bound), eligibility precheck precedence (`invalid_brief` before event match reasons), requested reviewer user/team selection, immutable source projection field order, stale-source recheck precedence (`source_unavailable` → match reason → `base_changed`), admission gate (`admission_unconfirmed`/`admission_denied`), provider request method/header/timeout/body field-order plan with system instructions and message order, dispatch failure `provider_unconfirmed`/`provider_not_contacted` classification, completion reply usage/choice validation (safe-integer counts, details/cached bounds, total/cached refine, trimmed report code-point bounds, refusal/function_call/tool_calls restrictions) and `reported`/`invalid_reply` outcome precedence | GitHub/provider network I/O, source parsing and JSON diff serialization, SHA-256 hashing/freeze identity, Request/Response/Headers and `AbortSignal`/`readBoundedJsonResponse`, grant/proxy calls, error throwing and async orchestration |
| `src/internet-policy.ts` | `internet_policy.blood` | hostname canonicalisation/refusal, pattern tokenizer and character classes, bounded DP matcher, policy parsing/error messages, combined allow check, settings policy list |
  | `openInternet` constant |
| `src/issue-triage-report.ts` | `issue_triage_report.blood` | triage.json validation (closed keys, priorities, safe paths, line ranges, list limits, exact error messages), section verification, comment rendering, priority mutation variables | host `sources.exists`/`lineCount` lookups and result typing |
| `src/leases.ts` | `leases.blood` | active lease count, refresh precedence, cap floor of 1, earliest expiry, grant/refusal | discriminated-union projection |
| `src/messages.ts` | `messages.blood` | zero-allocation Cursor reads; turn start (baseline vs last user), assistant reply assembly, last turn pair, settlement check, tool-activity timestamps, failure extraction and time scoping, failure key; single-pass batched `observeTurnMessages` for the poll path | message types |
| `src/models.ts` | `models.blood` | cursor-based recommended/first selection, lookup by ref, provider grouping order | `MODEL_CATALOG` data (catalogue JSON cached in TS) |
| `src/operator-reconciliation.ts` | `operator_reconciliation.blood` | proposal validation (closed field set, dates, SHA-256, quiescence proof, kind rules, exact errors), canonical quiescence/proposal JSON, receipt/owner/coverage/overlap key builders | SHA-256 digests via WebCrypto and typed proposal projection |
| `src/printable.ts` | `printable.blood` | control-character predicate allowing tab and newline | none |
| `src/public-git-refs.ts` | `public_git_refs.blood` | pkt-line service header, packet sizes, ref/capabilities/sha grammar, target ref resolution, duplicate/zero ref refusal | HTTP request, response streaming and size cap |
| `src/queue.ts` | `queue.blood` | capacity bounds/default, retry delay, capacity-rejection text, exported constants | JavaScript `Number()` coercion and `Error` message extraction |
| `src/secret-read-policy.ts` | `secret_read_policy.blood` | key name length/type validation and readable-list membership | `READABLE_SECRET_KEYS` Set and key constants |
| `src/settlement.ts` | `settlement.blood` | paused/exhausted/closed-turn classification, backoff window, timestamp bounding, hold projection | `ConversationState` type and field extraction |
| `src/slack-auth.ts` | `slack_auth.blood` | opt-in deny-by-default list semantics, first-refusal order, channel allowlist, approval verdict ordering | `fetchChannelMembers` network paging |
| `src/sse.ts` | `sse.blood` | frame splitting on blank lines, comment skipping, `event`/`data`/`id` field decoding, frame filtering, remainder retention | callback and per-parser buffer |
| `src/tar.ts` | `tar.blood` | absolute/drive/ `..` member checks, relative-link checks, root containment | thrown `Error` wrapper |
| `src/turn-model.ts` | `turn_model.blood` | model reference grammar (provider/segments/optional fragment), bounds and trim rule | `TurnModelUnavailable` class |
| `src/usage.ts` | `usage.blood` | durable event identity/sequence/date validation, totals and priced-failed-step rules, error taxonomy, UTC date conversion, reconciliation by source identity with max-price merge | `UnknownUsagePriceError` class and outcome mapping |
| `src/work-order.ts` | `work_order.blood` | `retainGoal` detection, detail trimming and limits, goal limit, message delivery/control-field refusal, prompt section assembly | result object projection |
| `src/workspace-file-limits.ts` | `workspace_file_limits.blood` | UTF-16 surrogate pairing, UTF-8 byte counting, decoded-text/raw-escape length limits, refusal codes | code-unit encoding and `TypeError` messages |
| `src/workspace-publication-contract.ts` | `publication_contract.blood` | receipt validation (schema version, UUID, commit, URL, integers, booleans), pattern validators, block guidance messages | `WorkspacePublicationError` class, RegExp constants, pattern-code mapping |
| `src/adapters/slack.ts` | `adapters_slack.blood` | mrkdwn escaping, form-urlencoded interaction payload decoding and JSON validation, UTF-16 chunking, Slack context formatting; signature compare uses Blood `constantTimeEqual` | WebCrypto HMAC in `verifySlackSignature`, transport types |
| `src/automation-delivery.ts` | `automation_delivery.blood` | 15-entry reason advice table, reason text fallback, bounded Slack delivery text (3000 units, trigger/turn headings, outcome labels) | `AutomationRun` type |
| `src/code-chat.ts` | `code_chat.blood` | GitHub-to-mrkdwn conversion (markers, headings, bold, links), 3500-unit truncation, channel id/name classification | Slack fetch/resolution and env types |
| `src/conversation-state.ts` | `conversation_state.blood` | phase transition table and `canTransition` | state types/constants and benign Slack command list |
| `src/conversation/idle-state.ts` | `idle_state.blood` | exact key set, version/id/generation/dueAt/createdAt/phase validation | types |
| `src/conversation/job-descriptors.ts` | `job_descriptors.blood` | 13-job vocabulary, fn↔kind lookup, payload field filtering and epoch fences, owner comparison, nearest-future coalescing | job types |
| `src/conversation/job-state.ts` | `job_state.blood` | fresh legacy alarm migration guard | types/constant |
| `src/conversation/lease-state.ts` | `lease_state.blood` | lease record field/error/acknowledgement validation | interface |
| `src/conversation/session-owner.ts` | `session_owner.blood` | embedded owner marker validation and metadata classification | storage transaction orchestration |
| `src/conversation/workspace-review-comparison.ts` | `workspace_review_comparison.blood` | comparable result, machine identity, profile JSON, latest-per-profile and baseline comparisons | types and union projection |
| `src/conversation/workspace-review.ts` | `workspace_review.blood` | check-path and route/method plans, comparison/result/check projection, repository projection, patch/summary selection and error/response plans, review binding/checkpoint and setup-report filtering/ordering, restore gates/refusal plans, Slack review fencing and check-status enrichment | store/checks/dispatcher/storage I/O, URLSearchParams extraction, Response/Blob construction, error-class throw mapping, clocks/hashing and orchestration |
| `src/conversation/workspace-publish.ts` | `workspace_publish.blood` | route/reply and error precedence plans, retained-metadata and binding/access/selection gates, review projection, start/resume/reconcile/stage and push-result/confirm plans, pull-request defaults, receipt/journal projection, evidence selection/composition/update/summary decisions | storage/DO and GitHub/runtime I/O, Response assembly, clocks, error classes and orchestration |
| `src/conversation/workspace-file-tools.ts` | `workspace_file_tools.blood` | tool names and registration descriptors/schemas, plugin gate, path grants, read/edit/head/observe input validation, canonical edit input and handle/ledger keys, proposed intent, claim/save plans, receipt/result/queue-position validation and projection, edit/inspect/read/head response plans, post failure text and dispatch gate | Request/Response and workspace fetch, ledger transactions, SHA-256/random UUIDs, timeouts, error-class throws and orchestration |
| `src/conversation/automations.ts` | `automations.blood` (reusing `turns.blood`, `branch_grant.blood`, `workspace_review_evidence.blood`, `work_turn_link.blood`, `conversation_admissions.blood` helpers and `abi.blood`) | control path and route/method precedence, scope/owner/destination fences, rule-fence and manual-run strict validation, stale-schedule and save/removal gates, stored-record and prior-run projection, public run/receipt ordering, live/bounded receipt selection, occurrence/admission/owner decisions, wake/arm scheduling plans, delivery readiness/destination verification/retry/exhaustion plans, stable status-view sorting and decoration, exact error/reply envelopes | Intl schedule planning, storage/DO transactions and locks, clocks, random UUIDs, Slack/GitHub/workspace I/O, error-class/Response construction and orchestration |
| `src/conversation/webhook-settings.ts` | `webhook_settings.blood` (reusing `branch_grant.blood` UUID validation, `conversation_admissions.blood` JSON helpers and `abi.blood`) | `mapHookData` payload/event/Unicode-code-point scalar projection and field order, strict create/update/rotate/revoke/test edit validation (UUID version/sentinel, safe-integer revision, event/field/reserved/duplicate/max-8 bounds, sample record), fence/owner/version/action current-gate precedence, test preview mapping, saved-hook view field order, ordered create/update/rotate/revoke effect plans and post-credential webhook/body assembly including rotation spread key order and secret omission | `webhookCredentials` cryptography, `crypto.randomUUID`, storage transaction/save orchestration, error class/`Response` construction |
| `src/conversation/control-plane.ts` | `control_plane.blood` (reusing `questions.blood`, `slack_forms.blood`, `workspace_review_evidence.blood`, `conversation_admissions.blood` and `control_auth.blood`/`abi.blood` helpers) | constants and denial feedback JS-trim/UTF-16 bound, answer input validation and fallback order, answer plan state/repository-turn gates, answer error classification precedence, owner/session/phase and pending-form gates, pending-forms access, question precheck/filter/projection and unavailable plans, Slack input/state gates and form selection/secret/field/answer validation, permission scoped/fallback/owner-session/reply-decision/live/error/generic-gate/scoped-result plans and permission telemetry descriptors, repository turn, reply-upgrade/form plans, form observation payload with explicit undefined markers, ok response and Slack catch envelopes | storage/DO reads and writes, transactions and locks, OpenCode client calls, SecretField sealing, clocks (`Date.now`), crypto/token generation, telemetry emission, error classes/throw mapping, `Response` construction and orchestration |
| `src/conversation/webhook-delivery.ts` | `webhook_delivery.blood` (reusing `automations.blood` route-path constants, `tenancy.blood` conversation-key parsing, `slack_forms.blood` JS number formatting, `provider_catalog_cache.blood` numeric JSON values, `conversation_admissions.blood` JSON/option helpers and `abi.blood`) | route/settings predicates, request/owner/ingest-owner/scope gates, receive hook/path/timestamp gates, 60-second 30-request rate plan, 7-day receipt liveness/key/expiry range/delete/log-key plans, duplicate conflict/replay plans, hook event-pattern validation and scalar payload mapping/projection, evaluation precedence, untrusted task assembly, blocked-entry/receipt/acknowledgement/error response plans | Durable Object storage/transactions/locks, D1 owner-identity reads, SHA-256 digests, random UUIDs, clocks (`Date.now`), `Request.json` parsing, `Response` construction and orchestration |
| `src/decision.ts` | `decision.blood` | System One envelope validation, answer/probability clamping and order, memory verdict, rules marker regex, 4000-unit trim | network fetch, System One constants, memory candidate request object |
| `src/email.ts` | `email.blood` | From identity, APP_ORIGIN normalisation, encoded links, text/HTML rendering and escaping, verification/reset copy | Cloudflare EMAIL binding sender |
| `src/harness-feedback-contract.ts` | `harness_feedback_contract.blood` | 3-key report validation, trimming, CRLF normalisation, Cc/Cf refusal | constants/types |
| `src/lifecycle.ts` | `lifecycle.blood` | stale action classification and timeout/settle windows | `ConversationState` type |
| `src/memory.ts` | `memory.blood` | text normalisation and instruction/invisible/credential refusal, scope user, duplicate/limit/character checks, usage, rendering, action parsing | storage reads/writes and route Responses |
| `src/conversation/memory-shadow.ts` | `memory_shadow.blood` (reusing `conversation_admissions.blood` JSON/ordered-object helpers and `abi.blood`) | shadow constants, deployment URL/API-key truthiness gate and nullish model default, source/decision validation, ordered record projection with absent-field omission and trailing fallback error, stored-list array normalization and bounded newest-first append planning | storage reads/writes, clocks (`Date.now`), decision provider calls/timeouts/catch fallback, error message coercion, request construction and async orchestration |
| `src/conversation/memory-port.ts` | `memory_port.blood` (reusing `workspace_profile.blood` `encode_uri_component`, `message_pipeline.blood` `mp_js_to_string`, `memory.blood` `memory_render_value`, `conversation_admissions.blood` JSON/ordered-object helpers and `abi.blood`) | settings URL/method/content-type/error constants, truthy-user context query with `encodeURIComponent`, nullish context team/user projection, ordered remember/forget bodies with conditional user/by omission and JS truthiness, write-outcome ok/entry precedence with `??` fallback error, soul/team/user prompt-block assembly with empty-block filtering | settings DO `fetch` seam, `response.json()` parsing/catch, unavailable error throwing, native null-body property-read TypeError, async orchestration |
| `src/native-execution.ts` | `native_execution.blood` | sample-to-summary projection | types |
| `src/onboarding.ts` | `onboarding.blood` | segment grammar, proxy allowlist, connected-provider check | types |
| `src/opencode-key-validation.ts` | `opencode_key_validation.blood` | provider key shape, issuer response policy, byte and timeout limits, catalogue validation and refusals | HTTP, stream reads, cancellation and timers |
| `src/rate-limit.ts` | `rate_limit.blood` | client key header precedence and forwarded CSV trim | binding call and 429 response |
| `src/repository-inspection.ts` | `repository_inspection.blood` | relative path safety, protected segments, Cc/Cf rejection, permission summary request parsing | types |
| `src/conversation/repository-inspection.ts` | `repository_inspection.blood` (reusing its path/request parser and `InspectionRequestOut`, `turns.blood` `turn_by_id`, `conversation_admissions.blood` ordered-object/strict-equality/number helpers, `provider_catalog_cache.blood` number values and `abi.blood`) | inspection owner classification (phase/session/turn/binding/turn-state/cancellation), pending-request ownership, active-grant binding/session/expiry boundary, repository-inspection/shell/apply/client request gates, grant reuse or creation with prior uses carry and exact field order, authorize-use matching/acknowledgement presence/200-use audit bound, redirect and once permission-reply field-order plans, post-transition binding/pending/expiry gate, acknowledgement mapping/order and result/error precedence | Durable Object/store reads and `transitionTurn`/`clearPermission` effects, admission lock, pending-runtime-upgrade callback, OpenCode `permission.get`/`reply`, `Response` construction, clocks (`Date.now` passed as `now`), `TypeError` mapping for an absent client permission summary and orchestration |
| `src/slack-images.ts` | `slack_images.blood` | model capability checks, suggestion filtering/limit 5, provider/id formatting, PNG/JPEG sniffing | download, redirects, stream caps, base64, URL and MIME normalisation |
| `src/slack-thread-ownership.ts` | `thread_ownership.blood` | claim/lookup body parsing and stored row validation | Durable Object storage and route |
| `src/workspace-patch.ts` | `workspace_patch.blood` | OID revision checks, filename/header formatting, patch header parsing, repository and byte-count validation | thrown error mapping and diff subarray |
| `src/workspace-profile.ts` | `workspace_profile.blood` | exact-key metadata objects, profile/discard/alias/control-event validation, encodeURIComponent key, lifecycle classification | constants/types |
| `src/workspace-revision.ts` | `workspace_revision.blood` | binding ID and base/commit/tree/remoteHead validation through patch revision rules | `WorkspaceRevisionBlocked` |
| `src/conversation/workspace-revision.ts` | `workspace_revision.blood` (reusing its selection parser, `conversation_admissions.blood` ordered JSON/strict-equality helpers, `control_plane.blood` JS string coercion and `abi.blood` helpers) | key/delivery gate, reviewed-revision validation, prompt and digest-text composition, session-availability gate, admission receipt classification, binding/checkout/remote verification gates and exact error/status/code plans | store/admission reads and writes, `turnDigest` SHA-256, `newTurn` UUID/clock inputs, `Response` construction, error classes/throw mapping, remote credential/network I/O and async orchestration |
| `src/conversation/recycle-route.ts` | `recycle_route.blood` (reusing `conversation_admissions.blood` ordered JSON-object helpers and `abi.blood` JSON helpers) | locked/usage-lifecycle gate order (pending upgrade, blocked, stream drain, checkpoint capture, container stop, lease release, snapshot clear, optional sync restart), outcome precedence, exact failure strings/status codes/body field order and success reply | callback invocation and ordering, `withLock`/`withUsageLifecycle` wrappers, `Response` construction, restart abort and async error propagation |
| `src/workspace-review-changes.ts` | `workspace_review_changes.blood` | revision match, total/file count rule, file/status/category validation, hidden path character check | union literal projection |
| `src/workspace-github-ci.ts` | `workspace_github_ci.blood` | run URL construction | zod schemas and route constants |
| `src/conversation/workspace-github-ci.ts` | `workspace_github_ci.blood` (reusing `workspace_review.blood`, `workspace_repository.blood`, `repository_inspection.blood`, `workspace_github_ci.blood`, `conversation_admissions.blood`, `slack_forms.blood` and `abi.blood` helpers) | retained history schema validation/normalization (strict field closure, safe integers/timestamps, commit/tree checks, run name trim/code-point bounds and Cc/Cf refusal, status/conclusion pairing, run limits, receipt parsing/equality and run-link validation), review-state classification, latest-run selection, updated-history ordering/dedupe/limit, refresh method/authority/selection/commit/body/busy/error precedence and admission-time repository-id/obsolescence/commit plans | Durable Object storage/store and settings/credential I/O, GitHub network calls, clocks (`Date.now`), admission orchestration, error classes/throw mapping, `Request`/`Response` construction and refresh flag orchestration |
| `src/workspace-sync.ts` | `workspace_sync.blood` | mode/commit/outcome guards | types |
| `src/branch-status-document.ts` | `branch_status_document.blood` | HTTPS origin allowlist decision (template substitution stays in TS) | static HTML template and `URL.origin` extraction |
| `src/conversation/provider-catalog-cache.ts` | `provider_catalog_cache.blood` | credential-to-provider connection attachment, missing-provider rows, cache slot/read/expiry/retention thresholds, live cache decision | Map/Durable Object storage and async cache orchestration |
| `src/conversation/provider-repair.ts` | `provider_repair.blood` (reusing `conversation_admissions.blood` JSON/ordered-object/strict-equality helpers, `slack_forms.blood` JS number formatting/coercion, `objective_evidence.blood` UTF-16 ordering, `control_plane.blood` JS string coercion and `abi.blood` JSON/UTF-16 helpers) | canonical stable JSON and escaping, key/request/repair validation (format/UTF-16/safe-integer/depth/size bounds), selection/source/prior matching and active/type precedence, identity and preview hash-input/response projections, eligibility/checkpoint/history/capsule-metadata/bundle/source/destination/current/activation/restored/pending/warm/prepare/preview-match/pending-limit gates, row creation/completion/effect descriptors and exact route/reply/error bodies | storage/DO transactions, R2/checkpoint encryption/decryption and body cancellation, OpenCode port calls, SHA-256 hashing, clocks (`Date.now`), error classes/throws, `Response` construction and async orchestration |
| `src/objective-evidence.ts` | `objective_evidence.blood` | graph validation (identifiers, closed values, limits), active receipt selection, contradiction/unknown propagation, deterministic shortest cause paths, report assembly | types only |
| `src/request-body.ts` | `request_body.blood` | Path canonicalisation, 17 route limits, byte ceilings and error replies | Stream reads, timers, cancellation and response construction |
| `src/settings.ts` | `settings.blood`, `settings_defaults.blood` | settings model validation, normalization, limits and default permission lists (permission counts/lengths, default poll interval, four-key env projection) | stored-settings types |
| `src/slack-command-format.ts` | `slack_command_format.blood` | model refs, argument cleaning, model/session list formatting, command parsing, suggestions and session choice resolution | Slack command wiring |
| `src/slack-commands.ts` | `slack_commands.blood` (reusing `slack_command_format.blood`, `slack_forms.blood`, `adapters_slack.blood`, `work_progress.blood`, `workspace_source_checkpoint.blood`, `workspace_repository.blood`, `workspace_review_summary.blood` and `abi.blood` helpers) | command routing and unknown-command text; setup query and fragment redaction; runtime-required/new/steer/stop/workspace plans; quota error classification and error reply; model catalogue filtering, active-model precedence, cold/model list/switch/suggestion plans; session directory filtering, stable recency sorting, argument cleaning, page/prefix/exact target selection and recheck replies; status panel ordering (work progress, attention/settlement/retry, source recovery/checkpoint/failure lines, workspace binding, retention, queue bounding/escaping, overdue/error problems) and session detail/form mutation; bounded Slack text escaping/truncation; memory scope/forget parsing, result replies and listing render; form precheck, pending-form precedence, cancel/show/parse/answer plans and reply strings | WHATWG URL serialization, locale collation, storage/workspace profile reads, Slack/OpenCode callback I/O, clocks, Error/String extraction, Promise orchestration and effect ordering |
| `src/slack-forms.ts` | `slack_forms.blood` | field visibility, form card/hint/button rendering, answer parsing and coercion, confirmation text | Slack button delivery |
| `src/work-turn-link.ts` | `work_turn_link.blood` | conversation/turn ID validation, form-urlencoded work paths/URLs, URLSearchParams-compatible link reading | `URL` origin normalisation |
| `src/workspace-publication.ts` | `workspace_publication.blood` | publication request validation, repository identity, matching-branch and pull-request response validation | GitHub HTTP calls, token handling, publication orchestration |
| `src/workspace-repository.ts` | `workspace_repository.blood` | repository URL/branch canonicalisation, selection/binding/receipt/import-identity validation, branch reference parsing, selection equality | error classes, logging, async conflict response parsing |
| `src/workspace-review-summary.ts` | `workspace_review_summary.blood` | bounded plaintext review summary rendering, Cc/Cf and bidi escaping, row/byte limits, GitHub CI section, summary filename | Zod validation of GitHub CI runs, Error throwing |
| `src/permissions.ts` | `permissions.blood` | safe/deny command tables, baseline/allow/ask/deny ordering, dotenv/SSH/metadata/state denials | settings/repository-inspection constant imports |
| `src/tenancy.ts` | `tenancy.blood` | tenant/agent validation and keys, conversation-key parse/format, tenancy mode, agent selection, channel resolution and role decision rules | D1 query execution, Response objects, binding reads |
| `src/workspace-check.ts` | `workspace_check.blood` | argv/request/intent/local-receipt validation, exact-key records, named string patterns, request projection and equality | async SHA-256 digest, validation error class, RegExp-to-pattern mapping |
| `src/workspace-review-evidence.ts` | `workspace_review_evidence.blood` | evidence marker, record validation/composition, delivery summary, bounded Markdown comment formatting, Cc/Cf and bidi escaping | publication error class, GitHub comment I/O |
| `src/questions.ts` | `questions.blood` | pending question/permission projection, option derivation, field filtering | route and Slack wiring |
| `src/work-progress.ts` | `work_progress.blood` | turn/conversation progress milestones, attention precedence, settlement/retry projections, labels and guidance | settlement/failure-policy re-exports |
| `src/recovery.ts` | `recovery.blood` | recovery request/action validation, queue summaries, blocker classification, snapshot payload and SHA-256 snapshot ID | host clock and storage/HTTP orchestration |
| `src/workspace-commit.ts` | `workspace_commit.blood` | commit message normalization and 1–200 limit, printable check, path safety/dedupe/limits and error strings | interface/wrapper union |
| `src/runtime-upgrade.ts` | `runtime_upgrade.blood` | pending intent and split manifest validation, timeout coercion/cap, restore verification decisions, completion receipt assembly and restore-error classification | WebCrypto context digest, client I/O, timers/AbortController, RuntimeUpgradeError class |
| `src/turns.ts` | `turns.blood` | turn retention, public projection, idempotency keys, admission, dispatch, queue revisions, cancellation, interruption evidence and batched turn-list view | WebCrypto SHA-256 in `turnDigest`, UUID/clock inputs, interfaces |
| `src/conversation/turn-list.ts` | `turns.blood` | bounded turn-list projection via one `turn_list_view` call (recent-20/active/queued filter, reverse order, queuePosition, conversation progress) | top-level status fields and source-checkpoint status |
| `src/branch-grant.ts` | `branch_grant.blood` | branch slot/grant validation, `sameRun`, target/scope identity derivation, bearer token exclusion and status rules | Zod schemas, D1 lookup, Response mapping, async grant issuing |
| `src/slack-workspace-commands.ts` | `slack_workspace_commands.blood` | Slack entity decoding, command allowlist, stable request-ID derivation, profile/status/repo/check/publish parsing and reply text | Slack/workspace HTTP calls, Request/Response handling, async orchestration |
| `src/conversation/slack-adapter.ts` | `slack_adapter.blood` (reusing `adapters_slack.blood`, `slack_command_format.blood`, `slack_images.blood`, `workspace_access.blood`, `work_progress.blood`, `turns.blood`, `delivery_controls.blood`, `backoff.blood`, `slack_forms.blood` and `repository_inspection.blood`) | event precheck/classification, mention stripping and command parsing; target/event routing, workspace-service/leave/setup-url plans, workspace/retention/secure-access/prompt assembly, access identity and workspace context; image selection/compatibility and refusal/queue/error/usage/session/turn/idle text; session reset patch and ownership detail; stop-notice gates/bodies, delivery actions, chunked/permission/final-reply bodies and Slack API retry/result decisions | Slack HTTP/Web API clients and network calls, Request/Response, store/storage/DO reads and writes, runtime/container/OpenCode/session I/O, clocks, hashing, error classes and orchestration |
| `src/workspace-check-dispatch.ts` | `workspace_check_dispatch.blood` | claim request/claim/completion/execution validation, base64 log canonicality and bounds, error-class envelopes | thrown error classes and async dispatch I/O |
| `src/conversation/workspace-check-dispatcher.ts` | `workspace_check_dispatcher.blood` | check notification text, usage sample/pin projection, unresolved classification, exported-request matching, prior execution/completion receipt gates, request ID formatting, dispatcher validation gates, route/error precedence, pending/status/notify/claim/complete/reconcile row and response plans | storage/DO and R2/checkpoint I/O, Request/Response assembly, timers/AbortController, clocks, SHA-256 hashing, error classes/throw mapping and orchestration |
| `src/conversation/workspace-check-registration.ts` | `workspace_check_registration.blood` (reusing `tenancy.blood` `parse_conversation_key_text`/`tenancy_mode_text`, `workspace_check_collector.blood` config projections and `abi.blood` JSON helpers) | strict-tenancy GitHub CI settings scope gate (parseable key required; onboarding rejected in strict; explicit legacy overrides D1), offline setup pin imageID/platform field-order projection, registry POST URL/method/content-type/body/error request plan, Slack notify token skip/post gate with authorization/body key order/timeout/redirect and strict JSON `ok === true` acknowledgement | env field reads, settings/Slack fetch I/O, `AbortSignal` timeouts, error throwing and orchestration |
| `src/workspace-check-collector.ts` | `workspace_check_collector.blood` (reusing `workspace_check_dispatch.blood`, `workspace_check.blood`, `conversation_key.blood`, `control_auth.blood`, `backoff.blood`, `messages.blood` and `abi.blood` helpers) | collector/offline config validation (token length/whitespace/alias rules, collector/image/platform/timeout bounds and optional machine pin), owner equality and parser shape/claimedAt/claim-request validation with error precedence, offline and host API route/method/cursor/key/UUID precedence, ordered access/offline/claim/stored-owner/acquire/completion/release gates and exact reply envelopes | env field reads, `URL`/`URLSearchParams` extraction, byte/UTF-8/JSON body decoding, settings/actor owner HTTP calls, clocks (`Date.now`), error classes/throw mapping and `Response` construction/orchestration |
| `src/workspace-check-snapshot.ts` | `workspace_check_snapshot.blood` | raw tree framing, snapshot header parsing, object/graph validation, canonical JSON and SHA-256, verify result | Node/WebCrypto object-OID digest helper, stateful compatibility builder, constants |
| `src/workspace-check-stream.ts` | `workspace_check_stream.blood` (reusing `workspace_check_snapshot.blood`, `workspace_check.blood`, `objective_evidence.blood` and `messages.blood` JSON helpers) | JSON-lines stream constants, byte/line limits, output plan (header prefix/separators/close), start/object/end line classification, header canonical prefix validation, object shape/canonical-line/strict-OID-order validation, UTF-8/JSON error classification, chunk/line/flush/finish gates | storage/R2/DO I/O, ReadableStream/TransformStream plumbing, SHA-256 hashing, stateful snapshot graph builder/object digest, TextDecoder/JSON.parse type/error mapping, error-class throws and orchestration |
| `src/agent-policy.ts` | `agent_policy.blood` | agent bound defaults, operator ceiling merge, owner policy validation (patterns, limits, budget/count) and changed-field projection | TypeScript settings/types and error-result projection |
| `src/workspace-project-setup.ts` | `workspace_project_setup.blood` (reusing `workspace_project_setup_report.blood` profile parsing/registry/projection, `workspace_check.blood` canonical base64 validation and `abi.blood` JSON helpers) | setup profile validation and canonical projection; manifest/lockfile byte/digest gates; lockfile/workspace/trusted-dependency validation; dependency map and package tuple/metadata/bin/integrity validation; platform compatibility with optional-branch pruning; package graph validation, selected/reachable package derivation, localeCompare-compatible ordering | `Bun.JSONC.parse` decoding, `TextEncoder`/`TextDecoder` round-trip preparation, SHA-256 digest computation, thrown `Error` mapping and orchestration |
| `src/workspace-project-setup-report.ts` | `workspace_project_setup_report.blood` | inventory rows/sort/dedupe, approval/profile/receipt/report validation, digest input, argv predicate and review projection | SHA-256 hashing, thrown error classes, package list projection |
| `src/conversation/workspace-project-setup-routes.ts` | `workspace_project_setup_routes.blood` (reusing `workspace_check.blood`, `workspace_project_setup_report.blood`, `workspace_repository.blood`, `messages.blood` and `abi.blood` helpers) | POST-only method/config gates, typed intent body key/approval validation and projected check-request validation/field order, report presence/collector/approval gates, exported-intent match (argv/binding/source/status/target), inclusive report time-window fences, approval-change comparison and exact refusal/catch response plans | Request body streaming and UTF-8/JSON decoding, env config reading, Request/Response/header construction, `Date.now` clock input, storage/DO reads via `checks`, error classes/instanceof mapping and orchestration |
| `src/workspace-offline-setup.ts`, `src/workspace-offline-setup-report.ts` | `workspace_offline_setup_report.blood` | offline fixture argv, file selection and encoding gates, evidence, report/ack/record validation and review projection | SHA-256 hashing, fixture file/input extraction, thrown error classes |
| `src/conversation/workspace-offline-setup-reports.ts` | `workspace_offline_setup_reports.blood` (reusing `workspace_offline_setup_report.blood` report/evidence/ack parsers, `workspace_check.blood` receipt/intent/request parsers and request equality, `workspace_repository.blood` binding canonical JSON and `abi.blood` cursor helpers) | method/config route precedence, report time-window and config match gates, exported intent request/binding/source/time gate, source intent/identity/evidence verification with malformed-source classification, pin equality and exact refusal/method/success reply and acknowledgement body plans | byte/UTF-8/JSON body decoding (`readWorkspaceCheckBytes`, `JSON.parse`, `TextDecoder`), checks/store/DO reads and writes, env config reads, clocks (`Date.now`), `Response` construction, error classes/throw mapping and orchestration |
| `src/conversation/workspace-offline-setup-report-store.ts` | `workspace_offline_setup_report_store.blood` (reusing `workspace_offline_setup_report.blood` report/ack/record parsers and limit/error constants, `workspace_check.blood` request parsing/equality and `abi.blood` JSON/cursor helpers) | prefix/key and scan-limit constants, retain stale gate (truthiness, exported status, exact JSON-string key-order equality for intent/expected and workspaceRepository/binding, same-request check with invalid-request classification), config rotation gate, acknowledgement plan field order, prior replay/conflict and invalid classification, retain >= 10 vs list > 10 capacity decisions, list-row key/prefix check, save key plan and clear delete plan | storage/DO get/list/put/delete and admission orchestration, `setupConfigCurrent` callback timing, SHA-256 report digest (`workspaceOfflineSetupReportSHA256`), existing `parseWorkspaceOfflineSetupRecord` validation wrapper, error classes/throw mapping and promise ordering |
| `src/turn-observation.ts` | `turn_observation.blood` | observational turn projection (threshold, overdue, timeout evidence, settlement state) | persisted state types |
| `src/accounting-policy.ts` | `accounting_policy.blood` | OpenCode version guard, ordered config precedence, malformed-entry diagnostics and message text | runtime package pin, async client/server info gate |
| `src/conversation/github-review-accounting.ts` | `github_review_accounting.blood` | provider config parsing, reserve/usage pricing, date and amount checks, acknowledgement matching and reserve outcome | fetch/Response orchestration and adapter class |
| `src/conversation/github-review-journal.ts` | `github_review_journal.blood` (reusing `github_review_trigger.blood` `match_review`, `abi.blood` JSON/UTF helpers and `slack_forms.blood` JS number formatting; turn creation reuses `turns.blood` through the TS `newTurn` wrapper) | journal constants/defaults, scope equality and rule delivery ownership, receipt seeding with event field projection and explicit undefined markers, save revision strict gate, enqueue decision precedence (occurrence dedupe, paused vs match-reason skip, queue cap 25), skip receipt dedupe and 80-entry recent truncation, queue plan (runID/occurrence key, ordered pending entry/receipt/turn, beginTurn held flag, schedule signal), update plan (ownership error, ordered patch/receipt merge with turnID preservation, undefined clearing and running-transition descriptor), finish plan (ownership no-op, status→turn state mapping, reason inclusion/retention, unconfirmed marker, recent truncation/pending shift and report append descriptor), retire plan (unresolved gates, rule revision increment, ordered queued cancellations and reverse recent prepends), head/resolution/wake gates | storage/DO transactions and reads/writes, UUIDs, `turnDigest` SHA-256, clocks (`Date.now`), store begin/transition/append effects, scheduling, error class/throw mapping and orchestration |
| `src/conversation/github-review-automation.ts` | `github_review_automation.blood` (reusing `github_review_journal.blood` `same_scope`, `automations.blood` review scope/binding gates, `branch_grant.blood` UUID validation, `agent_policy.blood` Cc check, `conversation_admissions.blood` ordered object/strict-equality helpers, `provider_catalog_cache.blood` integer JSON numbers and `abi.blood` JSON/UTF helpers) | rule-input validation/normalisation (reviewer/branch/labels/task bounds, UUID, trims and field order), path/read predicates, route/method precedence, read receipt projection with undefined markers, availability credential/config gates, connection precheck/scope/master/secret gates and success body, revision match, rule basis/existing selection, repository gate, rule-settings assembly with field order, save outcome, delivery status and exact error strings/status/cache-control | storage/DO reads/writes and transactions, GitHub/provider network I/O and bounded body reading, WebCrypto webhook-secret derivation, UUIDs, clocks, Response/header construction, error throwing and orchestration |
| `src/settings-reservations.ts` | `settings_reservations.blood` | reservation input parsing, retirement keys, ledger/hold/retirement validation, prior/row/final reserve decisions and release retirement | storage transactions, list caps, Response mapping, settings normalization |
| `src/provider-channel/protocol-messages.ts` | `provider_protocol.blood`, `provider_normalization.blood` | message bounds, assistant validity, discriminants, conversion, tool history and agent prompts | Zod projection and native issues |
| `src/objective-context-message.ts` | `objective_context_message.blood` | delivery timeline validation and canonical mailbox SHA-256 digest | zod schemas, deadline/current-time gate and mailbox storage |
| `src/objective-authority.ts` | `objective_authority.blood` | identity/grant/narrowing reason ordering, budget headroom and final decision projection | zod validation, live branch slot recomputation and contract fingerprint hashing |
| `src/agent-name-quota.ts` | `agent_name_quota.blood` | quota view/reset projection and mutation decisions (version, approval/outage, daily limit, next state) | zod schemas, Request parsing, DO transaction/storage and Responses |
| `src/conversation/scheduler.ts` | `conversation_scheduler.blood` | bounded failure-reason table, retry eligibility, owned-work and observation predicates | lifecycle/storage orchestration, clocks, logging/telemetry and error message extraction |
| `src/settings-usage-ledger.ts` | `settings_usage_ledger.blood` | usage-date validation, high-water/aggregate/coverage math, source keys, receipt/coverage/update conflict rules, amount predicates and cutover snapshot rows/blockers/legacy rows/hold assembly | storage transactions, bounded list scans, hashing, Zod/Response glue and snapshot ID canonicalization |
| `src/objective-mailbox.ts` | `objective_mailbox.blood` | receipt classification, access clock/expiry decisions, accept/deliver/incorporate state transitions and conflict ordering | zod schemas, scope equality, digest hashing, authorizer calls and DO transactions |
| `src/conversation/usage.ts` | `conversation_usage.blood` | execution terminal classification, replay plan/cursor math and terminal proof fencing | OpenCode log streaming, store persistence, settings ledger HTTP, hashing and error classes |
| `src/env.ts` | `conversation_sessions.blood` | model-reference parsing (`parseModelRef`) | environment constants and Worker/Container bindings |
| `src/conversation/sessions.ts` | `conversation_sessions.blood` | model plan/match/listing checks, title normalization, session lookup error classification, retention gate, baseline lookup and reset projection | OpenCode HTTP calls, store patches, runtime leases, logging and error classes |
| `src/conversation/cleanup-usage.ts` | `cleanup_usage.blood` | replay plan, nonterminal execution fence guard and missing-session/failure response decision | serialized usage queue, store patches, telemetry emission, exclusive cleanup and error message extraction |
| `src/conversation/idle-close.ts` | `idle_close.blood` | deployment seconds parsing, state eligibility reason selection and capped idle deadline calculation | runtime/storage/lease/job orchestration, random UUID generation, proof/archive/usage calls and telemetry |
| `src/conversation/final-replies.ts` | `final_replies.blood` | outbox row validation/error classification, legacy/prepared payload selection, source/owner fences, queue order, backlog limits, acknowledgements and retry backoff | storage transactions, hashing, Slack sends, scheduling, backlog events and delivery loop |
| `src/conversation/native-execution-usage.ts` | `native_execution_usage.blood` | owner/identity/sample/stored-row/request-binding validation and error reasons, merge/immutability decisions, summary reads, turn-ID dedupe and machine-time charging | storage transactions, batch grouping, encodeURIComponent storage key formatting and journal orchestration |
| `src/native-writer-intent.ts` | `native_writer_intent.blood` | canonical workspace-check request parsing and SHA-256 intent digest | validation error class and type surface |
| `src/conversation/native-writer-settlement.ts` | `native_writer_settlement.blood` | proof/facts/variant validation, reservation/fence/intent/stop verification, strict timing and edit-grant checks, payload selection and receipt classification | Stow post I/O, `Uint8Array` materialization and public type surface |
| `src/conversation/turn-native-writer.ts` | `turn_native_writer.blood` | call/handoff identity validation, handoff transitions and fences, claim decisions, pinned row validation/unresolved status, stopped decision and observation/result classification | storage I/O, host dispatch/settle, grant authority calls, token wiring and Result helper |
| `src/conversation/stow-native-writer.ts` | `stow_native_writer.blood` | host config/nonce/claim/machine validation, reservations and owner fence parsing, unverified/complete/unresolved/machine-receipt classification, cancellation claim/prepared fences and settle observation gates | storage transactions, Stow HTTP I/O, snapshot verification, proof persistence and tool wrapping |
| `src/conversation/native-writer-proof-store.ts` | `native_writer_proof.blood` | request-scoped proof reference shape, schema, digest, size, chunk layout and persistence decisions | chunked storage I/O, serialization, SHA-256, base64 codec and UTF-8/JSON decoding |
| `src/conversation/recovery-actions.ts` | `recovery_actions.blood` | orphan pending/permission-notification projection, action fences, retirement verification and transaction refusals | store/runtime/usage/job calls, admission lock, telemetry and `Response` |
| `src/conversation/missing-session.ts` | `recovery_actions.blood` | missing-session settlement plan, clear operations, public messages and counter/message report | store transitions/patches, runtime stop, lease release, logging and events |
| `src/conversation/turn-native-check.ts` | `turn_native_check.blood` (reusing `workspace_check.blood` and `abi.blood` helpers) | revision/call identity validation (UUID pattern and UTF-16 1–256 bounds), request-ID identity gate, active-turn owner extraction and session gate, foreign-owner gate, start/receipt command JSON-string equality errors, observation/no-receipt and receipt cleanup/completion/outcome classification, wait gate, publication/start result field order and explicit undefined markers | store/check/dispatcher/host/grant I/O, admission lock, request-ID hashing, `parseWorkspaceRepositoryReceipt`/`parseWorkspaceCheckRequest` error surfaces, error throwing and orchestration |
| `src/conversation/native-check-grants.ts` | `native_check_grants.blood` | grant scope/path validation, admission identity/state checks, replay/conflict ordering, access scope checks, pin/owner/source/current-authority decisions, revocation decisions and exact error strings | storage reads/transactions, clocks, repository validators, source head I/O and the `OperatorNativeCheckGrantDenied` class |
| `src/conversation/requests.ts` | `native_check_grants.blood` | `parseNativeCheckGrant` canonical grant parsing, bounded path safety/protected-segment checks, case-insensitive duplicate/prefix conflict rejection and sorted paths | message/Slack request types and grant type surface |
| `src/conversation/native-check-registration.ts` | `native_check_registration.blood` (reusing `workspace_project_setup_report.blood` intent/report paths, `workspace_offline_setup_report.blood` receipt segment, `workspace_review.blood` restore/check-path constants and predicate) | embedded source/writer grant-creation gate and write-available projection; ordered maintenance probe plan (`upgrade`→`workspace`→`provider_repair`) and short-circuit step decisions; connect effect order (`checks` then `writer`) gated on host/grants; revoke 409 unavailable vs read-body gate, exact 400 one-string-`turnID` body validation (JS unique-key/last-wins), admission result 200/404 `{revoked}` body; passive route path/method/branch precedence and restore-POST exclusion | WeakMap authority registry, `OperatorNativeCheckGrants`/`TurnNativeChecks`/`TurnNativeWriter` construction and host wiring, `Request.json` parsing/short-circuit, admission lock + `grants.revoke`, `Response.json` construction, error propagation and async orchestration |
| `src/conversation/native-check-tools.ts` | `native_check_tools.blood` (reusing `workspace_file_tools.blood` bounded identifier validation, `workspace_check.blood` UUID validation and `abi.blood`) | OpenCode tool context/identity validation (1–256 identifier charset, missing-context vs missing-identity precedence and field order), single-argument own-key count and UUID validation with JS argument-before-identity error precedence, and ordered check/writer plugin id plus start/result descriptors, keys, exact descriptions, `{codemode:true}` options and input schemas | CodeMode execution closure, `port().start`/`wait` I/O, async result `JSON.stringify`, `onError` awaiting/rethrow and orchestration |
| `src/conversation/internet.ts` | `conversation_internet.blood` (reusing `tenancy.blood` key parsing/conversation-key value, `images.blood` broker-turn detection, `internet_policy.blood` policy types and `abi.blood`) | workspace/provider-account/broker key classification, browser-required gate and ordered env-key stripping, native inspect support gate, startup branch selection (broker/unchanged/restricted, off-mode detection, filtered CA entrypoint), filter support precedence/ordered effects, broker token/policy/handler/interceptor gate and result projection, broker policy-change gate, running-policy inspect/hash/verify and strict label-mismatch comparison, exact error strings | Durable Object exports/container/handler I/O and reflections, settings reads and `internetPolicy` validation, `policyHash`/`sha256Hex` crypto, option object construction/identity, error throws and async orchestration |
| `src/provider-channel/protocol.ts` | `provider_normalization.blood` | chat/responses request normalization, option/tool/history checks, agent prompt gates, provider input assembly and protocol error decisions | zod parsing, serialized-size limits and Response/providerError glue |
| `src/provider-channel/protocol-replies.ts` | `provider_replies.blood` | reply error classification, chat complete/stream framing, Responses output and sequenced event stream construction | Response/header/status glue and transport |
| `src/conversation/workspace-lifecycle.ts` | `workspace_lifecycle.blood` | profile update/expected-tuple/name/retention validation, legacy-cleanup schema and intent checks, discard request/pending/current/alias/completion conflict decisions, ordered record and profile descriptors, route/method and error envelopes | storage reads/writes/transactions, clocks and random UUIDs, initial profile SHA-256 derivation, `cleanupOwned` calls and `Response` construction |
| `src/conversation/workspace-sync.ts` | `workspace_sync.blood` | route/method decisions, stored status selection and bindingID scoping, mode input validation and response envelopes, manual/automatic eligibility/busy/warm gates, outcome/record/syncedAt selection, arm/schedule/cancel and control-request plans, exact error strings | storage reads/writes, locks, clocks, token retrieval, GitHub/public head fetch, control HTTP calls, `AbortSignal` timers, schedule/cancel and `Response` construction |
| `src/conversation/workspace-repository-route.ts` | `workspace_repository_route.blood` (reusing `workspace_repository.blood`, `workspace_profile.blood`, `workspace_publish.blood`, `session_owner.blood`, `job_state.blood` and `images.blood` benign-control helpers) | route/method dispatch, selection-body and pinned-start preflight, stored/settings default plans, canonical selection merge/validation, storage metadata allowlist, tombstone-key/snapshot planning, benign-tombstone and unrelated-storage fences, busy/unrelated fresh gate and exact reply/error/result bodies and statuses | `Request.json` parsing, `Response`/header construction, store/storage reads and lock/exclusive/busy orchestration, clocks/random UUIDs, settings calls and thrown-error catch mapping |
| `src/conversation/repository-import.ts` | `repository_import.blood` (reusing `workspace_repository.blood` binding/receipt/identity parsers, canonical JSON builders and selection equality, `workspace_check.blood` UUID/digest checks, `publication_contract.blood` UUID validation and `abi.blood` JSON/UTF helpers) | importer endpoint/timeout/read-limit constants, indeterminate/refused/parse status classification, scope and peer-token UTF-16/control validation, exact response field/scope/digest/receipt validation and canonical projection, stored binding/identity conflict precedence, import scope matching, request header/body/timeout plan, immutable revision-input construction, revision UUID formatting/verification and persist-acknowledgement decisions | trusted fetcher network I/O, `AbortSignal.timeout`, bounded response reading, body cancellation, WebCrypto SHA-256, store reads/writes, error classes/throw mapping and orchestration |
| `src/conversation/workspace-preflight-route.ts` | `workspace_preflight_route.blood` (reusing `workspace_preflight.blood` validation/projection, `conversation_admissions.blood` ordered object spread and `abi.blood` JSON helpers) | GET-only method dispatch, warm/control-token gate, control fetch and bounded body-read request descriptor, status/body parse gate, report schema-version classification, feedback override plus canonical report validation/projection, content-length/content-type/cache-control header mutation plan and process-failure not-running/unavailable reply plans | `Request`/`Response` construction and header cloning, `TextDecoder`/`JSON.parse`, body streaming through `readWorkspaceCheckBytes`, `AbortSignal.timeout`, container control fetch, feedback capability reads, `Error` throwing and async `useWarm` orchestration |
| `src/conversation/turn-replies.ts`, `src/work-run-transfer.ts` | `turn_replies.blood` | queue entry projection and receipt fragments, replay/conflict/expired and refused response plans, queue refusal/acceptance bodies and statuses (duplicate/queuePosition), cancel response plans, output availability/replay classification, completion/settlement/retry ownership, decoded-id validation, passive route target classification, transfer-source eligibility and `workRunTransferReplyFits` | Request/Response/header glue, URL decode/JSON parse, store/usage/work-order reads, `sha256Hex` hashing, `publicTurn`/`turnProgress`/`turnAttention`/`settlementStatus`/`turnRetryStatus` calls, branch receipt/turn-list and replay/work-order orchestration |
| `src/conversation/message-pipeline.ts` | `message_pipeline.blood` (reusing `work_order.blood`, `turn_model.blood`, `native_check_grants.blood`, `turns.blood`, `turn_replies.blood` and `conversation_admissions.blood` helpers) | message intake/classification (JS-trimmed text, empty/non-string refusal, nullish delivery default and replaceQueue/steer gates, work-order parse/prompt assembly, model/revision gates, idempotency-key regex with JS string coercion, replay key requirement and native-check grant admission availability/writer/shape order), ordered maintenance gates, steer/interrupt branch and idempotency-topic decisions, key settlement release/mark order, duplicate/queue/admit/claim/replay ordering, dispatch and session-failure ordered effect descriptors, budget-refusal and unknown-dispatch plans, turn-record creation/exclusion marker, and exact accepted/refused/duplicate/delivery/unknown response field order | Request/Response construction, store/storage/DO reads and writes, budget/session/delivery-control/OpenCode/Slack I/O, clocks, UUIDs, SHA-256 `turnDigest`, error classes/throw mapping and orchestration |
| `src/conversation/startup-context.ts` | `startup_context.blood` (reusing `tenancy.blood` conversation-key parsing, `conversation_key.blood` branch detection, `images.blood` broker-turn detection, `internet_policy.blood` settings-policy parsing, `lifecycle.blood` timeout constants, `conversation_admissions.blood` JSON/strict-equality helpers, `provider_catalog_cache.blood` number values and `abi.blood`) | queued-source ownership precedence (webhook/automation/slack/http), observe session/dispatched gate before policy validation, turn-fact projection and key order (branch, repository status/configured/unbound, pending/recorded/unknown checkpoint, first matching turn strict restored, baseline truthiness, network unknown/broker off/bounds+internet unrestricted-filtered-off precedence and invalid-policy refusal, capped/unspecified budget, timeout minutes), metadata v/source/facts spread ordering and session+operation observation match | the latest observation slot, extracting only the read state/settings fields, error mapping for invalid stored Internet policy and orchestration |
| `src/conversation/readiness.ts` | `readiness.blood` (reusing `conversation_admissions.blood` JSON/bool helpers and `objective_evidence.blood` JavaScript-order sorting) | constants/timeouts, workspace restore query, source-restore transport/failure classification and ordered log/detail/clear plans, restore failure/success log plans, account renewal/refresh boundaries, provider settings spread/isolation/revision and onboarding credential-filter/create plans, configuration/broker/isolation gates, container-start proof/evented-persistence/unexpected-repository/receipt-order decisions, prepare-container and upgrade image/quiescence/transaction gates, busy/phase/reservation/onboarding classification, changes internet/version/observe rules, identity and container-bound gates, settings-restart early-return/defer/restart/error order, fast-path gate, configure plan/body spread order, provider-sync setup/after-start ordering, restore fetch/branch/fingerprint-clear, seed body/decrypt/failure plans, settings-version patch and container-ready log projections | DO storage/transactions and state store, container control HTTP, OpenCode and workspace network I/O, archive crypto/decryption, clocks (`Date.now`), error classes/throws (`AccountingPolicyError`, `WorkspaceRepositoryConflictError`, `RuntimeUpgradeError`, `SourceCheckpointReadError` mapping), logging side effects and async orchestration |
| `src/conversation/turn-retry.ts` | `turn_retry.blood` | active same-turn retry selection, resume/backoff/baseline decisions, retry eligibility gates (retryable failure, turnID present, cancellation ownership), schedule plans (attempt limit/exhausted suffix, after-message selection, attempt increment, reason, nextAttemptAt backoff, patch/job/counter/event/log fields), delivery prompt plans (missing session skip, prompt text, reservation metadata input) and success/failure patch plans (promptedAt, promptFailures, slow retry, attempt-limit error event) | store patches/getTurn lookup, runtime `withClient`/session prompt/startup metadata, delivery count/event, `jobs.schedule`, `logEvent`, clocks (`Date.now`), error message extraction/truncation and orchestration |
| `src/conversation/turn-observation.ts` | `conversation_turn_observation.blood` (distinct from `src/turn-observation.ts` / `turn_observation.blood`) | active observation turn selection (phase/turnID/sessionID/turn state and session), fresh tool-activity predicate and observation-age cutoff extension, provider-outcome expectation (closedTurn, dispatched reservation, observed phases), payload staleness/fence/skip precedence, busy and resume-dispatched decisions, stale/settlement/timeout plans (duration log fields, running patch or idle advance, timeout report/count/log, pause message, finish failure), settled-outcome and pump/run-error branches, pending-retry backoff and streaming/settings poll cadence plans with settings fallback, and stop-observation current/requested/observedStop/settled projection | store/storage reads and writes, runtime upgrades/scheduler fences, admissions/runtime pump and deferred-stop calls, timers and clocks (`Date.now`), `logEvent`, counters, missing-session settlement and orchestration |
| `src/conversation/budget-reservations.ts` | `budget_reservations.blood` | acquire already-dispatched projection, reserve request payload, 429 finite amount normalization and denial message/field ordering, 409 legacy/retired clear decision and error fallback, non-OK/unreadable messages, success reference validation (ok, reservation ID, YYYY-MM-DD grammar), save result and granted projection; dispatch date check and observation plan (poll offset, payload/reason/session); release date/ownership check, request payload, non-OK/unreadable skip and retirement response validation/clear decision | store/storage reads and writes, Settings fetch, `crypto.randomUUID`, clocks (`Date.now`), error message extraction, `WorkspaceRevisionBlocked` rethrow, `mutateConversation` and orchestration |
| `src/conversation/accounting-cutover.ts` | `accounting_cutover.blood` | preview local blockers (session, non-idle phase, queued message, reservation), ledger blockers (unavailable, holds, ledger blockers, receipt), runtime proof validation (response ok, proof ok, policy id, non-empty generation, persistence bool), durable log state machine (unreadable rows, single sync marker, aggregateID, safe-integer/monotonic/missing watermark, row id/created/seq/owner validation, execution fence, started/terminal/step sequence tracking, finish without sync), inspect timing/execution/step/backward-cursor blockers and runtime/log status projection, ordered unique blocker list, canonical snapshot assembly with row projection/stable date sort and exact field order, plan response, preview 200/503 response plan, apply recovered/different receipt, blocked/changed plan, cutover request payload, response passthrough and 503 envelope | store/usage/runtime reads, log streaming, runtime port and `recordProof`, `verifyAccountingPolicy`, WebCrypto SHA-256/`TextEncoder`, admission/usage locks, settings fetch, clocks/timeouts, error message extraction and orchestration |
| `src/conversation/runtime.ts` | `conversation_runtime.blood` (reusing `readiness.blood` port/no-container constants, `conversation_admissions.blood` JSON helpers, `provider_catalog_cache.blood` number values, `slack_forms.blood` JavaScript number formatting and `abi.blood`) | runtime constants, process-local state transition plans (pause/invalidate/reset, proof generation linkage, mark-verified fields), confirmed-stopped precedence, inactivity guard/timeout, start/stop decisions and lifecycle/observation/span/log plans, snapshot option merge and stale fallback plan, network source and fetch field-order descriptor, port/control-proxy/authorization plans, warm-control token/container gates, raw-port entry and readiness retry/snapshot fallback limits, and exact not-ready/container errors | container binding/start/destroy/getTcpPort, startup/snapshot I/O, promise coalescing (`ensureReady`), `Request`/`Response`/`URL`/`AbortSignal`, timers/delays, `Date.now` clocks, telemetry/log emission, error throwing and async orchestration |
| `src/conversation/runtime-gate.ts` | `runtime_gate.blood` (reusing `abi.blood` UTF-8/JSON helpers and `conversation_admissions.blood` ordered JSON helpers) | fair gate transition plans: immediate use/exclusive admission precedence and queue fence, synchronous demand epoch accounting, pending-writer accounting, FIFO writer/contiguous-reader batch drain order, release transitions, strict kind/state/queue validation and ordered admitted-waiter descriptors | Promise waiter resolvers, async operation invocation, try/finally release orchestration and Waiter callback queue storage |
| `src/conversation/runtime-upgrades.ts` | `conversation_runtime_upgrades.blood` (distinct from `src/runtime-upgrade.ts` / `runtime_upgrade.blood`) | pending lookup/ownership and hasPending decisions, live-operation gate, preview pending resume response and blocked conditions (ledger authority/holds/blockers, session change, queue/reservation/checkpoint/phase), buildPlan blockers in exact order (session, idle, queue, reservation, checkpoint, live local operation, pinned evented image regex/target extraction, already evented variant, ledger authority/hold), local snapshot projection with recovery queue summary, plan core/planID input and evented plan fields, runtime proof check/availability, quiescence/after-checkpoint proof gates, preview draft/error envelopes, apply replay/plan/pending/container/receipt decisions, fixed error code/status/message table, apply catch envelope and checkpoint part gate | store/storage reads and writes, runtime/container/lease/checkpoint calls, control port fetch/JSON, `verifyAccountingPolicy`, WebCrypto SHA-256, WebCrypto-backed plan/snapshot hashing, admission/recovery/usage/runtime locks, clocks (`Date.now`), error message extraction and orchestration |
| `src/conversation/delivery-controls.ts` | `delivery_controls.blood` | schedule job plan (active observe retry payload/timing/reason and FIFO head admission retry timing/payload), steer text trim/refusal, unavailable/admission/active-turn gates, success/failure/ambiguous outcome shapes and event descriptor, stop follow-up trim and phase/turn/active refusal precedence, interrupt target normalization and deferrable cold-stop gate, ordered handler plans (durable intent preparation, queue write/enqueue/replace/clear/retry timing, stop-requested mark, pending/record/claim fences, outcome and exact response shapes), turn cancel target/terminal/queued decisions and queued removal/schedule plans, deferred-stop recovery gate and stop messages | storage/store transactions and mutations, `withLock`, clocks (`Date.now`), `crypto.randomUUID`, SHA-256 `turnDigest`, `newTurn`, provider steer/interrupt calls, job scheduling, event delivery and orchestration |
| `src/conversation/lease-renewal.ts` | `lease_renewal.blood` (distinct from `conversation_lease.blood`, `leases.blood` and `lease_state.blood`; reuses `abi.blood` JSON/UTF helpers) | one `lease:renew` step decision: absent-intent adoption gate on exact `adopt-running-lease` reason, native-enabled and running-container truthiness (with lazy native/container queries), presence-wins precedence over any reason, strict-false stopped-container release gate (`null`/absent maintenance), and ordered port-operation plans (`ensureHeld`, `releaseUnused`, `beforeRenew`→`maintain`) | `status()` read, `ensureHeld`/`releaseUnused`/optional `beforeRenew`/`maintain` port effects, `nativeEnabled()` config read and container-running property read, step execution and orchestration |
| `src/conversation/lease.ts` | `conversation_lease.blood` (distinct from `leases.blood` and `lease_state.blood`) | conversation-side lease intent/retry decisions: status unreadable error, ensureHeld disabled/released/current branches, renew/maintain missing/released/acquire classification, releaseAfterStop/releaseUnused gates and stop confirmations, release-pending retry records with cleared errorCode, ordered persist/clear/count/telemetry/throw effect descriptors, acquire pending/acknowledgement timing and 429/non-OK/network/ack failure decisions, release failure/success decisions and acknowledgement JSON object strict `ok === true` validation | storage reads/transactions, Settings fetch, `AbortSignal` timeouts, job schedule/cancel, advisory counters, telemetry emission, `withSpan`, clocks (`Date.now`), serialization queue and orchestration |
| `src/conversation/admissions.ts` | `conversation_admissions.blood`, `conversation_admission_runtime.blood` | enqueue recovery/maintenance gates, queue entry construction and field order, blocked/branch/waiting-key ordering, branch task expired/conflict/replayed decisions, begin-turn/store-job/abandon plans, accepted outcome announce and queued Slack text/blocks notices, queued retry patches and wake-head timing; claim gates/start plan, drain gates/telemetry, head eligibility/time/phase fences, queued turn/session selection, session-failure precedence and retry/finish plans, revision release/block gates, automation hold reconciliation/disposition classification/cleanup plans, budget denied/conflict/unavailable/already-dispatched/granted decisions, dispatch marker/scope/ambiguous/success plans, accepted-turn bookkeeping failure/settled telemetry, resume-dispatched advance/wake plans and start-run time/patch/turn/job/turn-started plans; reuses `turns.blood` (`waiting_key`, `claimed_queued_revision`), `queue.blood` constants/capacity and `budget.blood` `next_budget_reset` | storage/store transactions and `mutateConversation`, locks, UUIDs, clocks (`Date.now`), error message extraction, `verifyRevision`, session/prompt/settings/startStream, job scheduling, delivery/telemetry emission, budget/session/automation calls, `withLock`/claim scope and orchestration |
| `src/conversation/workspace-checks.ts` | `workspace_checks.blood` (distinct from `workspace_check.blood`, `workspace_check_dispatch.blood` and `workspace_check_snapshot.blood`) | turn-owner matching (matching binding, active turn match/reserved/safe), owner parsing/identity/grant validation, public check request projection and base-operator refusal, freshness status/body current/stale/unknown and embedded revision rules, read deadline/chunk limits, upload descriptor header/digest validation, stored-source metadata/length/framing and stream source/digest acceptance, source metadata and offline/project setup gates, embedded reuse/recovery/head fencing/requested/exported intent projection, list/create/intent-limit/busy/eligibility/binding-conflict gates, route/method/id/operation plans, exact error/response plans, review evidence classification and review payload projection | storage/R2/DO reads/writes/transactions, decryption/encryption, crypto keys and SHA-256 hashing, container control HTTP/git/network I/O, streams, `AbortSignal`/timeouts, clocks (`Date.now`), error classes/throw mapping, orchestration and `Response` construction |
| `src/conversation/workspace-check-source.ts` | `workspace_check_source.blood` (reusing `workspace_check.blood` OID predicate, `workspace_check_snapshot.blood` base paths, `workspace_repository.blood` receipt parsing/canonical binding JSON, `conversation_admissions.blood` JSON helpers, `alerts.blood` number formatting and `abi.blood`) | OID predicate; bound-base vs working HEAD and snapshot request path/body plans with exact field order and own-undefined preservation; checked-HEAD receipt/binding/JSON-equality/mode/worktree/commit/tree/width/target validation with invalid-receipt vs unavailable precedence and exact 409 unavailable decision | `CheckError`/`WorkspaceRepositoryValidationError` classes and throw mapping (including native TypeError for nullish bodies), `AbortSignal`/timeouts and control fetch orchestration |
| `src/conversation/workspace-access.ts` | `workspace_access.blood` (reusing `turns.blood`, `control_auth.blood` and `slack_forms.blood`) | issue/submit/tool input validation (actor/turn/capability patterns, workspace-key bounds, strict tool keys, UTF-16 limits), route/method/auth/scope gates, request/live-link/active/scope classification, catalog/error/lookup/saved-status/workspace-source projections, request-access and migration plans, prompt claim/message/posted projections, stage/verified/expired/remembered record plans with explicit undefined-marker preservation, credential preimage projection, connection JSON equality, observe/continue/expire/resume/can-resume/patch/synthetic decisions and prompt/status text | Durable Object storage/transactions, vault and Settings credential RPC, Slack/workspace HTTP, WebCrypto SHA-256, UUID/capability randomness, clocks (`Date.now`), logging/error throws, `Response` construction and orchestration |
| `src/workspace-access-ingress.ts` | `workspace_access_ingress.blood` (reusing `workspace_access.blood` actor/turn/capability/key validation, `work_turn_link.blood` conversation-key pattern and form decoding, `conversation_key.blood` percent decoding, `workspace_profile.blood` encodeURIComponent, `tenancy.blood` key parsing/prefix and tenancy mode, `control_plane.blood` JS string coercion and `abi.blood` JSON/text/whitespace helpers) | Slack connect-button action_id classification; button-value JSON parsing and connect-target key/turn validation with encoded path; signed actor validation and normalization; channel ownership decisions (resolved agent-prefix match, unbound legacy-mode legacy-key acceptance, legacy namespace check, invalid/unavailable denial); link refusal and private-link message projections; connect page form/script/CSP/header-order rendering; urlencoded content-type prefix/whitespace/semicolon rules; URLSearchParams-like field decoding with trim/last-hash-tail/capability/key validation; connect route target/protocol/GET/POST/origin precedence; forward-submission response status precedence; ordered submit/link payload plans | Slack signature/canary checks, D1 channel resolution, conversation stub fetches, Slack replies, bounded request body reading and `TextDecoder`, crypto capability nonce, clocks, logging, `Response` construction and async orchestration |
| `src/conversation/checkpoints.ts` | `checkpoints.blood` (reusing `archive_policy.blood`, `workspace_profile.blood` and `objective_evidence.blood`) | constants/prefix/part-key/archive request plans (strict encrypted match, encoded `since`, timeout), source quiescence and crypto-key/decrypt gates, latest manifest/recorded/legacy mode and selection, missing manifest/recorded errors with telemetry reasons, split verification precedence (incomplete, metadata, plaintext policy, object mismatch, stream overflow, empty), prune retention/delete ordering, upload mode/metadata/head verification, require-part and legacy/state/workspace response-gate error precedence, publication manifest/patch field order, retry gate/abandon/recovered/retry ordered effects, capture success/failure patch/telemetry/timing plans and explicit undefined markers | storage/R2/DO reads/writes/transactions, container HTTP/streams, archive crypto/keys/hashing, clocks (`Date.now`), `checkpointFailure` classification and error classes/throws, `withSpan`/telemetry emission, runtime-use wrapper and orchestration |
| `src/conversation/source-checkpoint.ts` | `source_checkpoint.blood` (reusing `workspace_patch.blood` and `checkpoints.blood`) | constants/path/route/request plans (method/allow precedence, capture request URL/body/header/timeout/redirect and response 413/504/non-OK precedence), matching-source binding/base equality and public receipt projection preserving key order, status field order (workspace checkpoint time, strict pending, activity-after-capture turns, failure/restore nullish projections), `checkpointFailure` size-limit-over-timeout classification, key/presence/metadata/length/digest verification gates with error-code precedence, publish base/binding/patch-key/source-record/patch plans, download plan/recheck/header/error mapping (404/409/503 and corrupt/missing/unavailable precedence) | store/R2/container I/O, streams/timers, archive crypto/keys, SHA-256 hashing, clocks (`Date.now`), restore-record parsing in `workspace-source-checkpoint.ts`, error classes/throws and orchestration |
| `src/conversation/branch-receipt.ts` | `branch_receipt.blood` (reusing `turns.blood`, `work_progress.blood`, `workspace_source_checkpoint.blood`, `source_checkpoint.blood`, `messages.blood` and `abi.blood` helpers) | binding/task truthiness and status selection (unused/unclaimed/unavailable), turn lookup with strict bindingID/digest presence and equality gates, lost-queue reconciliation, progress/attention projection with explicit undefined state preservation, recovery projection (workspace checkpoint time, strict pending, matching-source SHA-256, activity after capture, legacy/versioned restore-failure reason, source/workspace failure reasons and exact key order) | `ConversationState`/types only; wrapper delegates one wasm call; no I/O, clocks, crypto or error classes |
| `src/conversation/reconciliation.ts` | `reconciliation.blood` (reusing `recovery.blood`, `operator_reconciliation.blood`, `messages.blood`, `usage.blood`, `workspace_profile.blood` and `slack_forms.blood` helpers) | live/build/authority/review gates (ledger hold ownership, central snapshot/basis/current-budget validation, observed blockers, existing receipt, recovery classification), observed-actual message/baseline/settlement/fence/blocker ordering and evidence reference, draft-base field order/accounting projection/summary formatting, draft body/same-review comparison, apply entry/owner/digest/existing-receipt/retirement/ack/clear plans and marker/reply shape | storage/DO reads and writes, recovery/usage locks, settings/control HTTP fetch, runtime quiescence orchestration, WebCrypto SHA-256 digests, RPC/container calls, error catches and `Response` construction |
| `src/conversation/images.ts` | `images.blood` (reusing `turns.blood`, `workspace_profile.blood`, `workspace_repository.blood`, `job_state.blood`, `tenancy.blood`, `operator_reconciliation.blood` and `abi.blood` helpers) | container instance profile defaults/standard/custom/unsupported, image settings projection, evented-canary trim/key match and fresh-routing flag, start image selection/error precedence and start option plan (profile/startup env field order), snapshot skip/broker-resume gates, fresh list-entry/fetched/state validation (allowed fields, turn freshness, benign Slack history, pending repository, admission/seen/pending/queue/slack/slackEngaged/transport/announcedForms rules), canary list-entry/fetched/state validation with error precedence, prepare stored/select/fresh-result and load-variant binding plans, snapshot clear/capture projections | storage/DO reads and writes, runtime image binding and container start/snapshot calls, telemetry/clock emission, error throws and orchestration |
| `src/workspace-source-checkpoint.ts` | `workspace_source_checkpoint.blood` (reusing `workspace_patch.blood` limits, `slack_forms.blood` JS number formatting and `abi.blood` JSON helpers) | path/version/label tables (restore reasons, next steps, bounded cause codes, checkpoint route errors, checkpoint phases/reasons), legacy enum parsing and versioned restore-failure record validation (schemaVersion/reason/at safe-integer, HTTP 100–599 or cause vocabulary, case-insensitive 40/64-hex commits, detail key order), short-commit display, failure detail precedence (HTTP/status/cause label, head_mismatch expected/actual commits and equal-short-commit suffix), message/display field order and optional fields, restore-result proof validation (status/reason gates, non-negative safe-integer counts, reconciled/skipped stray-field checks, base/head/code validation and exact error), checkpoint-failure label/display maps with undefined preservation | WebCrypto SHA-256 hashing, clocks (`Date.now`), `Error` construction/throw mapping, JS prototype edge compatibility for non-object failure values and orchestration |
| `src/workspace-preflight.ts` | `workspace_preflight.blood` (reusing `workspace_repository.blood` commit validation and `abi.blood` UTF-16/JSON helpers) | read-only/unverified report gate, repository head/branch/dirty/kind validation, bounded string/list/name/tool/finding/suggestion/feedback validation with exact error-message precedence, setup/check suggestion policy, blocker/status consistency and exact nested key-order report projection | public interfaces/types and `Error` throw mapping |

| `src/conversation/github-review-runner.ts` | `github_review_runner.blood` (reusing `github_review_journal.blood`, `github_review_trigger.blood` and `abi.blood` helpers) | wake reschedule boundary, process phase order, lazy reserved-vs-configured config resolution and truthy gate, rule/scope currency checks, reservation admit plan and admission gate, reserve retry/denied/granted precedence with denied reservation clearing, dispatch receipt/update field-order plans, finish ownership no-op/unreported uncertainty/settling patch with undefined reason, settlement outcome classification and recovery/record/release decisions | locks, journal/accounting I/O, report/provider/GitHub network I/O, clocks/UTC date formatting, error mapping and orchestration |
| `src/conversation/provider-onboarding.ts` | `provider_onboarding.blood` (reusing `onboarding.blood`, `provider_catalog_cache.blood`, `conversation_admissions.blood` and `abi.blood` helpers) | credential/status gates with exact 403/405 precedence and envelopes, active static-key credential filtering/order, provider connection status, debug empty gate and full field-order projections, route prefix slicing and catalogue detection, settings-restart gate, proxy request/response plans and all 503 failure envelopes | storage/store/identity/provider I/O, control-port fetch, clocks, error classes/throws, Response construction and orchestration |
| `src/conversation/agent-providers.ts` | `agent_providers.blood` (reusing `provider_catalog_cache.blood` credential parsing and number formatting, `turn_model.blood` model-ref validation, `conversation_admissions.blood` JSON/strict-equality helpers and `abi.blood`) | fetch path/method gate before body parsing, browse-command operation/owner truthiness classification, queue decrement/release gate and 503 failure envelope, model/opencode-device page readiness, catalogue projection (standard key/oauth method filtering, required-form-without-default omission, key label defaulting, opencode device filter, first-credential needsAuth matching via strict optional equality and needs_auth status, field order, incomplete error), model projection (chat type truthiness, JS ref concatenation, variants, turn-model filter, incomplete error), load renew gate and 60 s retry backoff, handle action precedence (refresh/poll/integration conflict/checkEncryption/disconnect/connect/catalogue and pendingLabel), read catalogue sign-in gate/kind, connect plan provider lookup/method availability/precedence and success/error replies, OAuth public attempt URL/expiry validation, field-order projection and internal attempt record, poll receipt/expired/recovered/conflict/cancel/complete/status precedence with completion expiry state updates, commit credential selection and OAuth device-grant validation | Durable Object store/cache/queue/flight state, OpenCode/provider network I/O, URL parsing, clocks (`Date.now`), `crypto.randomUUID`, error throwing, `Response`/header construction and async orchestration |
| `src/conversation/opencode-device.ts` | `opencode_device.blood` (reusing `agent_providers.blood` `AP_CONSOLE_SERVER`/`ap_str_eq_field`, `conversation_admissions.blood` ordered-object/strict-equality/undefined helpers, `provider_catalog_cache.blood` number formatting, `slack_forms.blood` JS number parsing and `abi.blood`) | device credential recognition preserving the original `&&` falsy operand result (`""`/`null`/`undefined`/`0`/`false`), renewal eligibility selection/order, strict expiry boundary, unrecognized-account precedence, request URL/method/redirect/timeout/headers/body key order and response bounds, Response.ok gate and error precedence, token access/refresh/lifetime/org-id validation and normalization, organization-change strict equality (including reference inequality for objects/arrays), expires computation and merged credential field order; `agent_providers.blood` commit-plan device-grant validation reuses this predicate | store reads/writes, network/serialized-queue I/O, `readBoundedJsonResponse`, `AbortSignal.timeout`, clocks (`Date.now`), error throwing and async orchestration |
| `src/conversation/workspace-project-setup-report-store.ts` | `workspace_project_setup_report_store.blood` (reusing `workspace_project_setup_report.blood`, `workspace_check.blood` and `abi.blood` helpers) | constants/key/prefix and exact key gate, ack/report record probe/finalize plans with field order and explicit undefined markers, intent/binding matching, retain replay/conflict/stale gates and capacity boundaries, list capacity/ordering/row key checks, save and clear plans | storage/DO reads/writes and transactions, admission I/O, clocks, SHA-256 hashing, error classes/throw mapping and orchestration |
| `src/conversation/workspace-project-setup-source.ts` | `workspace_project_setup_source.blood` (reusing `workspace_project_setup_report.blood`, `workspace_check.blood`, `workspace_repository.blood` and `abi.blood`) | approval-backed pinned source plan/descriptor projection (package.json and bun.lock bounds and digest selection), identity gates, unique path/mode file selection, base64 length guard, decoded size/digest gates, Git object OID equality, ordered blob match plan, stream oid/seen gate and intent/report match decision with invalid-digest classification | Buffer base64 decoding, SHA-256/Git object hashing, seen-set state, error/WorkspaceCheckValidationError mapping and orchestration |
| `src/conversation/turn-execution.ts` | `turn_execution.blood` (reusing `settlement.blood`, `messages.blood`, `turns.blood`, `slack_forms.blood`, `workspace_review_evidence.blood`, `conversation_admissions.blood` and `abi.blood` helpers) | constants, stream-start/settings/state/end and SSE event-name classification/seen-count/pump/usage triggers, pump latch/phase/observe-tool/requested-stop/continuation plans, stalled-settlement detection, pause and stalled-close patch/counter/log/event plans with explicit undefined markers, finish-trace attributes, completion-prelude/turnCompletion idempotence/terminal-usage gates, public-reply selection, budget-release/outcome/report-failure/slack-reply/settled-event/archive-event/queue-wake/memory-review/telemetry plans, verified-stop reuse, permission-id projection/inspection-grant gates/notification skip-send/backoff/event order and failure envelopes, Slack question precheck/state/prepare/retry-filter/post action-block bodies (UTF-16 slicing and 2000-unit action filter)/retry backoff/announce slice and failure envelopes | store/DO reads and writes, transactions and `mutateConversation`, runtime/OpenCode/container network I/O and streams, `AbortController`/timers/timeouts, clocks (`Date.now`), error message extraction/classes, delivery counts/events/logging/telemetry emission, `ConversationTurnRetry` delegation and orchestration |
| `src/conversation/telemetry.ts` | `conversation_telemetry.blood` (reusing `conversation_admissions.blood` JSON/field/string helpers and `abi.blood`) | event allowlist/component classification (39 events across admission/turns/checkpoints/recovery/leases/permissions/runtime), identifier/runtime-generation/reason-code/trace-id validation, allowed result outcomes, safe-integer/non-negative finite numeric field gates, ordered envelope field plan excluding traceId until validated | clock (`new Date().toISOString()`), optional trace getter and try/catch, sink/`logEvent` effects, outer observational try/catch and static telemetry checker contract |
| `src/conversation/jobs.ts` | `conversation_jobs.blood` (reusing `job_descriptors.blood`, `conversation_admissions.blood` and `abi.blood` helpers) | kind-before-time schedule validation, exact error messages, safe-integer epoch check, owner-coalesced effective deadline, ordered payload spread with `dueAt`, durable Lifecycle push body, function-to-kind/handler dispatch classification and payload normalization | Lifecycle capability services, `jobs.list`/`get`/`push`/`cancel`, host-context hops, handler dispatch, host task/alarm-work tracking, `Date.now()` clocks and error throwing |
| `src/conversation/session-host.ts` | `session_host.blood` (reusing `conversation_admissions.blood` JSON/strict-equality helpers and `control_plane.blood` JS string coercion) | embedded/native host selection, availability and wiring descriptors, ordered prepare/use/submit effect plans, native prompt delivery/message-id/default-source/field-order plan and receipt session/operation strict-match acknowledgement with exact error | OpenCode harness/client calls, accounting-policy verification, repository-import closure delegation, error classes/throw mapping and async orchestration |
| `src/github-workflow-runs.ts` | `github_workflow_runs.blood` (reusing `github_review_source.blood` shared GET request plan/authorization/lowercase equality/response gate, `workspace_github_ci.blood` run schema/run URL/page limit, `workspace_repository.blood` commit predicate, `conversation_admissions.blood` ordered JSON helpers, `slack_forms.blood` number formatting and `abi.blood` helpers) | repository URL→slug and commit/token input validation, workflow-run GET request plan (endpoint/header/timeout/byte cap), repository identity gate, provider page bounds, exact push/SHA/repository row matching, ISO `updated_at` JS `Date.parse` normalization (fractions, offsets, 24:00, date normalization), shared run schema projection, invalid-row filtering, empty-page handling, duplicate-ID rejection and truncation precedence | GitHub network I/O, `Headers`/`AbortSignal`/`readBoundedJsonResponse` and body cancellation, `GitHubWorkflowRunsError` construction/throw mapping and async orchestration |
| `src/alert-scheduling.ts` | `alert_scheduling.blood` (reusing `conversation_admissions.blood` ordered-object helpers, `control_plane.blood` JS value helpers, `slack_forms.blood` JS number semantics and `abi.blood` JSON helpers) | metric/event/path constants, ordered source-failure and partial log descriptors, `/alerts/check` request plan with metrics key order and leases cap/active normalization, source-failure escalation high-water gate with reservation/alert payload formatting, failed-post log descriptor | source collection, Settings DO transport, Slack posting, clocks, error-string coercion, logging I/O, Response construction and async orchestration |
| `src/alert-delivery.ts` | `alert_delivery.blood` (reusing `workspace_check_registration.blood` Slack post URL/method/content-type constants, `conversation_admissions.blood` `ca_set`/`ca_member`/`ca_opt_field`/`ca_truthy_option`/`ca_raw_json`/`ca_str_json`/`ca_bool_json` helpers, `control_plane.blood` `ctrlp_js_string` and `abi.blood` JSON helpers) | severity classification (strict `=== "escalation"`), escalation-channel nullish fallback vs notice channel, token/channel truthiness delivery gate, JS value/string coercion for channel/token/message, Slack post request descriptor (URL/method/authorization/content-type), emoji prefix/text and ordered channel,text JSON body | env field reads preserving original access order and the second `SLACK_BOT_TOKEN` read, global `fetch` I/O, best-effort catch and async orchestration |
| `src/conversation/harness-feedback-work.ts` | `harness_feedback_work.blood` | Verification, enqueue, retry and receipt plans | Store and issue calls |
| `src/conversation/runtime-access.ts` | `runtime_access.blood` | Warm access and readiness identity gates | Runtime calls and clocks |
| `src/github-review-preview.ts` | `github_review_preview.blood` | Input, reviewer and binding checks, trigger matches and reply plans | Bounded body reads, WHATWG pathname parsing, GitHub calls and HTTP responses |
| `src/github-review-source.ts` | `github_review_source.blood` | Source validation and projection | GitHub requests and native errors |
| `src/work-run-transfer-route.ts` | `work_run_transfer_route.blood` | Request, claim, snapshot and offer decisions | Storage, authentication I/O and responses |
| `src/workspace-access.ts` | `root_workspace_access.blood` | Catalog, Slack URL, status and connection selection | Environment and network access |
| `src/workspace-team-store.ts` | `workspace_team_store.blood` | Team directory, invitation and membership plans | Transactions and storage |
| `src/slack-ingress.ts` | `slack_ingress.blood` | Signature gates, event routing, tenancy and acknowledgement | Signature verification, registration and HTTP I/O |
| `src/conversation/workspace-review-selection.ts` | `workspace_review.blood` | Revision query validation, bound receipt selection and head matching | URLSearchParams reads and native errors |
| `src/automation-webhook-route.ts` | `automation_webhook_route.blood` | Scope, proofs, forwarding and response plans | WebCrypto, settings and HTTP I/O |
| `src/slack-intake.ts` | `slack_intake.blood` | Mailbox admission, deduplication and status | Storage and HTTP I/O |
| `src/ticket-intake.ts` | `ticket_intake.blood` | Repository allowlist, issue and source identity, bounded text, label rules, receipt keys, issue JSON and prompt | Public constants and types, JSON and UTF-16 wire conversion |
| `src/conversation/slack-workspace-context.ts` | `slack_workspace_context.blood` | Retry matching, authored messages, requester, turn and history selection | Digest calls and asynchronous sequencing |
| `src/slack-notices.ts` | `slack_notices.blood` | Notification text, Block Kit fields, stop states and queue context | UTF-16 transport |
| `src/slack-workspace-review.ts` | `slack_workspace_review.blood` | Review command and check formatting, publication evidence and output limits | Workspace reads and native errors |
| `src/slack-interactivity.ts` | `slack_interactivity.blood` | Button routing, permission and form dispatch, feedback | Actor lookup, dispatch, Slack requests and logs |
| `src/slack-receipt.ts` | `slack_ingress.blood` | Receipt eligibility and reaction response handling | Slack fetches and telemetry |
| `src/slack-canary.ts` | `slack_canary.blood` | Probe routing, ownership, timestamp and claim decisions | Form and JSON parsing, timers and binding calls |
| `src/slack-access.ts` | `slack_access.blood` | Tenant, actor and policy gates | Membership and directory reads |
| `src/slack-automation-destination.ts` | `slack_destination.blood` | Destination validation, scope matching and thread URLs | Credentials, JSON parsing, signals and Slack I/O |
| `src/slack-policy-store.ts` | `slack_policy_store.blood` | Policy validation, operator views, direct message rules and freshness | Database reads, storage, ordered JSON and hashing |
| `src/automation-index.ts` | `automation_index.blood` | Owner checks, paging, expiry and legacy archival | Settings storage and HTTP responses |
| `src/automation-schedule.ts` | `automation_schedule.blood` | Daily rule validation, cursor contract, calendar search, offset ordering, fold and catch-up decisions | Native dates, Intl timezone observations and error construction |
| `src/agent-automations.ts` | `agent_automations.blood` | Cursor, registry, summary and provisional cleanup gates | Settings and conversation fetches, cancellation and response serialization |
| `src/workspace-peer.ts` | `workspace_peer.blood` | Private route, origin, authorization requirement and body limits | Bearer verification, bounded body reads and forwarding |
| `src/workspace-access-slack.ts` | `workspace_access_ingress.blood` | Ephemeral reply plans and acknowledgement | Slack credentials, body serialization, bounded reads and native errors |
| `src/workspace-project-setup-policy.ts` | `workspace_check_collector.blood` | Collector facts, approval byte bounds and platform checks | Token comparisons, UTF-8 measurement, JSON parsing and digest |
| `src/workspace-revision-snapshot.ts` | `workspace_revision_snapshot.blood` | Path validation, snapshot projection and Git tree order | Unicode normalization, byte arrays and WebCrypto |
| `src/workspace-authority.ts` | `workspace_authority.blood` | Active tenant and agent match, manager role precedence | Session gate and live selection lookup |
| `src/workspace-owner-identity.ts` | `workspace_authority.blood` | Authority availability, timestamp validation and identity field order | D1, JSON serialization and digest |
| `src/workspace-team-route.ts` | `workspace_team_route.blood` | Team operations, discovery, selection and bootstrap gates | Bounded requests, Settings calls and D1 |
| `src/workspace-project-setup-ingress.ts` | `workspace_project_setup_ingress.blood` | Collector route, authorization and approval decisions | Bearer verification, report parsing, digest and forwarding |
| `src/workspace-setup-report-forward.ts` | `workspace_setup_report_forward.blood` | Upstream passthrough, request and digest acknowledgement, response policy | Binding calls, serialization, parsing and response construction |
| `src/agent-name.ts` | `agent_name.blood` | Raw character rejection, whitespace normalization, scalar limit and content requirement | Unicode property checks and NFC |
| `src/agent-preferences-route.ts` | `agent_preferences.blood` | Scope, snapshot, revision, patch, error and version plans | Public projection, headers, parsing, clock and serialized save |
| `src/agent-name-route.ts` | `agent_name_route.blood` | Session, ownership, operation and rename gates | Binding reads, request parsing and atomic D1 update |
| `src/agent-internet-route.ts` | `agent_internet_route.blood` | Operator method, tenant, revision and write plans | Binding calls, JSON comparison, clock and storage |
| `src/agent-tool-route.ts` | `agent_tool_route.blood` | Conversation key, path rewrite and body selection | URL parsing, authorization header and conversation binding |
| `src/agent-name-suggestion.ts` | `agent_name_suggestion.blood` | Suggestion availability, quota, completion and payload decisions | Provider credentials, requests, grants, quota storage and Unicode facts |
| `src/agent-provider-route.ts` | `agent_provider_route.blood` | Provider command routing, submissions and live model approval | Session digest, credentials, headers and binding calls |
| `src/agent-access-grant.ts` | `agent_access_grant.blood` | Browser grant validation, revision, invalidation and receipt plans | DB, mapping digest, UUID, clock, storage and telemetry |
| `src/agent-access-store.ts` | `agent_access_store.blood` | Session choice validation, scope conflicts and binding checks | Settings storage, URL encoding and UUID generation |
| `src/retry.ts` | `linear_retry.blood` | Callback budget, attempt gates and linear backoff | Callback invocation, timer scheduling and error identity |
| `src/agent-provider-store.ts` | `agent_provider_store.blood` | Revision checks, tombstones, projection and reconciliation order | Vault operations, opaque credentials, comparisons, storage and client calls |
| `src/browser-agent-access.ts` | `browser_agent_access.blood` | Session projection, tenant constraint and scope checks | HTTP, session identity, CSRF and agent selection reads |
| `src/agent-access.ts` | `agent_access.blood` | Home and delegated selection, discovery and switching | D1, session facts, Settings and team lookups |
| `src/identity-health.ts` | `identity_health.blood` | Health configuration and ordered schema probes | Binding facts and D1 queries |
| `src/browser-work-scope.ts` | `browser_work_scope.blood` | Browser route authorization, registry filtering and response plans | HTTP, session checks, bindings and native errors |
| `src/auth-config.ts` | `auth_config.blood` | Ordered public configuration checks and method responses | Private environment reads, CHS trusted origins and HTTP |
| `src/conversation-registry.ts` | `conversation_registry.blood` | Registry actions, branch retention, order and public fields | Storage, stable sort, native conversions and clock |
| `src/auth-email.ts` | `auth_email.blood` | Email signup, reset and verification plans | Auth, rate limits, CHS redirects and D1 |
| `src/tenant-provisioning.ts` | `tenant_provisioning.blood` | Default agent IDs, display names and tenant repair | SQL, private names, clock and telemetry |
| `src/secret-fields.ts` | `secret_fields.blood` | Vault key grammar, answer validation and write order | Private values, UTF-8 lengths and concurrent vault writes |
| `src/auth-session.ts` | `auth_session.blood` | Session binding, lifetime, authorization and CSRF gates | Cookies, credentials, HMAC, comparisons, D1 and HTTP |
| `src/auth-slack.ts` | `auth_slack.blood` | Slack sign-in, redirects and ordered callback decisions | OAuth, state, cookies, credentials, binding and audit |
| `src/auth.ts` | `auth_factory.blood` | Session and password policy, rate limits and auth construction | CHS secure defaults, Better Auth, bindings and callbacks |
| `src/auth-origins.ts` | `auth_config.blood` | HTTP loopback exception | URL normalization, environment and CHS strict resolver |
| `src/vault-access.ts` | `vault_access.blood` | Vault status, refusal and response fields | Vault, private values, exceptions and HTTP |
| `src/vault-records.ts` | `vault_records.blood` | Legacy key conversion, migration ordering and read guards | Storage, ciphertext, clock and telemetry |
| `src/credential-read.ts` | `credential_read.blood` | Credential retrieval, refusals and failure logging | Settings requests, private values, exceptions and telemetry |
| `src/workspace-credential-vault.ts` | `workspace_credential_vault.blood` | Workspace credential ownership, target resolution and verified writes | Private IDs, digests, transactions, vault and HTTP |
| `src/vault.ts` | `vault.blood` | Namespace selection, default scope, agent routing and seed policy | CHS Vault, cryptography, Settings handles and storage |
| `src/worker-routes.ts` | `worker_routes.blood` | Route parsing and cancellation classification | HTTP, URI decoding and native errors |
| `src/provider-channel/model.ts` | `channel_model.blood` | Provider completion validation, accounting and outcome | Provider requests, secret material and typed content |
| `src/browser-attachment.ts` | `browser_attachment.blood` | Attachment configuration, discovery and retries | Filesystem, process, clock and credential checks |
| `src/provider-channel/keys.ts` | `provider_keys.blood` | Key eligibility, quota, admissions and operation order | Hashes, credentials, storage and clocks |
| `stow-workspace.ts` | `stow_workspace.blood` | Workspace ID grammar and loopback endpoint validation | Ordered identity reads, paths, private credentials and frozen output |
| `src/browser-mcp.ts` | `browser_attachment.blood` | Browser plugin visibility, scope and bridge fallback | Ordered environment bindings and secret values |
| `src/browser-host.ts` | `browser_host.blood` | Browser container defaults, validation and command templates | URL parsing, path resolution and container invocation |
| `src/browser-tunnel.ts` | `browser_tunnel.blood` | Tunnel configuration, startup ordering and failure handling | Private credentials, token file, child process and loopback socket |
| `src/tenancy-admin.ts` | `tenancy_admin.blood` | Operator routes, refusals and tenant, agent and channel projections | Authorization effects, bindings, SQL, secrets and HTTP |
| `src/provider-channel/routes.ts` | `channel_routes.blood` | Endpoint, response action, polling, MIME, limit and failure policy | Request streams, credential scope, IO and serialization |
| `src/provider-channel/types.ts` | `channel_routes.blood` | Provider error classification | Public types, model name and JSON response |
| `src/provider-channel/jobs.ts` | `channel_jobs.blood` | Command and alarm lifecycle, recovery, settlement and polling | Private input, Settings storage, transactions and provider IO |
| `src/provider-channel/broker.ts` | `provider_broker.blood` | Eligibility, proof expiry, grant and admission order | Storage, credentials, proxy grant and Settings access |
| `src/provider-channel/broker-key.ts` | `channel_routes.blood` | Private turn isolation and broker response identity | Agent namespace and identity projection |
| `src/provider-channel/broker-egress.ts` | `provider_broker.blood` | Egress checks and settlement decisions | Private provider requests, inference, billing and IO |
| `src/provider-channel/agent.ts` | `provider_agent.blood` | Agent lifecycle and observation policy | Private payloads, grants and Durable Object calls |
| `src/mcp.ts` | `mcp.blood` | Connector gate, routes, polling and result fields | Token comparison, SDK schemas and IO |
| `src/branch-mcp.ts` | `branch_mcp.blood` | Branch tool routes, result projection and errors | SDK registration, grants, URL and IO |
| `src/credential-broker.ts` | `credential_broker.blood` | Operation matching, request limits, target and response checks | Ordered reads, vault access, authorization, fetch, redaction and audit |
| `src/settings-credentials.ts` | `credential_broker.blood` | Request envelope and route errors | Vault and request IO, JSON parsing and audit scheduling |
| `src/settings-credential-audit.ts` | `credential_broker.blood` | History limits and retention | Clock, UUIDs and storage |
| `src/provider-channel/repository-broker.ts` | `repository_broker.blood` | Startup isolation, expiry and ordered guards | Interception, grants, persistence and model IO |
| `src/provider-channel/repository-broker-authority.ts` | `repository_broker.blood` | Selection, live authority and budget checks | Parallel reads, proof hashing and settings |
| `src/runtime-quiescence.ts` | `runtime_quiescence.blood` | Evidence checks, proof fields and deadline bounds | SDK calls, session data, cancellation and hashing |
| `src/ticket-intake-webhook.ts` | `ticket_intake.blood` | Delivery policy with shared review MIME, signature and forwarding checks | HMAC, bounded reads, decoding and forwarding |
| `src/provider-egress.ts` | `provider_egress.blood` | Proxy grant, request limits, authorization and response policy | Credentials, digest comparison, streams, parsing and upstream IO |
| `src/provider-proxy-config.ts` | `provider_egress.blood` | Model and token guards, configuration constants | Secret shape, SDK object assembly |
| `src/onboarding-github-token.ts` | `onboarding.blood` | GitHub verification gates and refusal policy | Credential, network and Settings writes |
| `src/objective-plan.ts` | `objective_plan.blood` | Manifest validation and branch projection | Property snapshots, hashing and turn digest |
| `src/http-json.ts` | `request_body.blood` | JSON object results and response limits | Native parsing, decoding, streams and cancellation |
| `src/objective-authority-check.ts` | `objective_authority.blood` | Live budget, availability and refusal precedence | Owner and grant resolution, Settings reads and UTC date |
| `src/objective-integration.ts` | `objective_integration.blood` | Checker identity, candidate freshness and receipt dependencies | Ordered field reads, projection and native errors |
| `src/objective.ts` | `objective_control.blood` | Stored claims, cancellation, recovery and review | Authorization, storage transactions, lookup and enqueue |
| `src/harness-feedback-config.ts` | `harness_feedback_config.blood` | Configuration availability and preflight | Environment reads, secret comparisons and URL parsing |
| `src/harness-feedback-routes.ts` | `harness_feedback_routes.blood` | Route selection and feedback refusal order | Request reads, authentication and response construction |
| `src/index-messages.ts` | `message_pipeline.blood` | Public message validation, grant precedence, replay and forwarding | Request decoding, callbacks and fetch |
| `src/harness-feedback-github.ts` | `harness_feedback_github.blood` | Approval, issue creation and rate limits | GitHub I/O, credentials, clocks and hashing |
| `src/auth-routes.ts` | `worker_routes.blood` | Auth provider dispatch and path boundaries | URL parsing and provider calls |
| `src/provider-channel/repository-broker-calls.ts` | `repository_broker_calls.blood` | Claim, dispatch and recovery decisions | Transactions, clocks and provider I/O |
| `src/index.ts` | `worker_routes.blood` | Ingress precedence, agent allowlist, access and session selection, readiness, API resources, permission gates | URL and header access, handler dispatch and streaming |
| `src/state-events.ts` | `state_events.blood` | Slack control provenance, dedupe and expiry | Ordered reads, typed rows and tombstone updates |
| `src/settings-do.ts` | `settings_sources.blood`, `settings_budget.blood`, `settings_retention.blood`, `settings_cutover.blood` | Reconciliation inventory, budget, leases, retention and cutover | Storage and locale collation |
| `src/conversation/request-boundary.ts` | `conversation_route.blood` | Dispatch, preview and request decisions | Lazy reads, JSON parsing and HTTP responses |
| `src/stow-workspace-check-source.ts` | `stow_workspace.blood` | Import verification, history bounds and check publications | Immutable reads, file comparisons and Git snapshots |
| `src/state.ts` | `state_holds.blood` | Reservation transitions and dispatch guards | Serialized storage, reference comparisons and writes |
| `src/work-run-transfer-store.ts` | `work_run_transfer_store.blood` (reusing `turn_replies.blood` `TR_TRANSFER_REPLY_LIMIT`, `alerts.blood` `format_number`, `abi.blood` JSON/UTF/`trim_js` helpers and `std.text.ascii_lower_str`) | store constants (select column list/order, reply/list/cleanup bounds and exact error texts), TransferRow-to-record projection with field order and nullable fields (null/falsy row -> null), reply UTF-8 byte gate with exact 65536-byte error, JavaScript-whitespace trim plus ASCII-only email normalization, recipient offer eligibility (strict expiry, recipient digest match, claimed-owner branch) and claimed-owner projection | D1 prepare/bind/first/run/all and SQL atomic claim snapshot guard plus EXISTS joins, clocks (`Date.now` in cleanup), `Error` throwing, promise sequencing and orchestration |

## What remains in TypeScript

- **Cloudflare runtime integration**: Durable Objects, alarms, D1, R2, KV,
  rate-limit bindings, request routing and SSE transport in `src/index.ts`,
  `src/conversation.ts`, `src/settings-do.ts` and `src/conversation/`.
- **Network and async I/O**: Slack/GitHub/OpenCode HTTP calls, stream paging,
  WebCrypto signing and hashing.
- **Schemas and route glue**: Zod request schemas, `Response` construction,
  storage transactions and state machines around durable objects.
- **Data tables beside their consumers**: `MODEL_COUNT`/`MODEL_CATALOG`,
  `KEY_PATTERN`, publication RegExp constants and secret key names stay where
  the web bundle and other modules already import them; Blood validates against
  or receives them explicitly.
- **Unicode-table-heavy helpers**: `agent-name` (NFC normalisation). Cc/Cf
  classification is implemented in Blood (`repository_inspection.is_control_or_format`)
  and reused by objective-evidence, workspace-review-summary and
  workspace-review-evidence.
- **Other host-dependent modules**: `src/archive-crypto.ts` (WebCrypto), the HTML
  template in `src/branch-status-document.ts`, and root-level control-server /
  runtime/opencode route modules.
- **Container-side servers** (`control-server.ts`, `runtime/`): they run in the
  container image and keep using the same Worker modules where they share code.

## Neutrality and open ticket alignment

The zero-import wasm module runs the same decision code on Workers and the
standalone Bun host, so ported policy no longer depends on Worker bindings or
transports. Relative to the open tickets:

- **PORT-5b.1 (#488)** — the Blood backend is a real pure-Wasm candidate with
  measured size, startup and per-call latency, no ambient imports and explicit
  output bounds. Process supervision and native execution remain separate
  native candidates.
- **PORT-2 / PORT-3 (#458, #459, #487)** — job vocabulary/payload/owner/
  coalescing, admission/turn state and budget/lease rules are already in Blood;
  scheduler, storage and transactional adapters remain TypeScript.
- **PORT-6 (#462)** — decision modules can compile without Worker globals; the
  Worker composition root still owns bindings, telemetry and transports.
- **Neutral caller surface / G1-C (#849)** — questions, permissions, turns,
  tenancy, approval, workspace checks and Slack/workspace command decisions
  share one implementation across clients and hosts; hosted isolation still
  requires brokering credentials and removing strict-mode fallbacks.
- **#459 / #695 / #802 / #458 / #487 / #803** — usage-ledger conflict/aggregation
  rules, conversation-usage replay decisions, ledger cutover snapshot
  assembly, conversation session lifecycle, cleanup-usage, idle-close,
  final-reply outbox, native execution usage, native-writer intent and
  settlement, `TurnNativeWriter` state-machine, Stow native-writer host and
  proof-store reference decisions, recovery/missing-session policy,
  native-check grant/admission and grant-request parsing policy, objective
  mailbox operations, agent-name quota, scheduler job/observation policy,
  provider request normalization, reply/stream construction, workspace
  lifecycle profile/discard/legacy-cleanup decisions, workspace-sync
  route/status/manual/record decisions, workspace repository-route
  route/preflight/default/selection/tombstone/storage-gate and reply decisions,
  turn-reply/queue/cancel/status/route/
  transfer-source decisions, same-turn retry decisions, conversation
  turn-observation decisions, conversation budget-reservation
  acquire/dispatch/release decisions, conversation accounting-cutover
  preview/proof/log/inspection/snapshot/plan/apply decisions and conversation
  runtime-upgrade pending/resume/plan/apply decisions, conversation
  delivery-control steer/stop/cancel/deferred-stop decisions,
  conversation-side lease intent/retry/acknowledgement decisions, conversation
  admission enqueue/drain/dispatch/accept decisions, immutable workspace-check
  turn-owner/freshness/upload/embedded/route/review decisions, workspace-access
  request/live-link/scope/observe/resume decisions, workspace-review
  selection/comparison/route/restore decisions, workspace-publish
  route/binding/access/stage/receipt/evidence decisions, workspace file-tool
  validation/intent/result/registration decisions, workspace-check dispatcher
  notification/usage/receipt/notify/claim/complete/reconcile decisions,
  message-pipeline intake/maintenance/delivery/queue/admit/replay/dispatch
  decisions, checkpoint archive/publication/retry/capture decisions,
  source-checkpoint capture/download/verification/status decisions, Slack
  adapter event/routing/brief/prompt/delivery/stop/card/API decisions,
  control-plane answer/form/permission/question/observation decisions,
  operator-reconciliation preview/apply/ack/clear decisions, container
  image-selection/start/freshness/snapshot decisions, startup-context
  selection/observation/metadata decisions, workspace project setup/offline
  setup source/report/route/store decisions, workspace-check
  registration/collector/source/stream/preflight/repository-route decisions,
  archive-key ring selection, branch-receipt projections, provider
  repair/onboarding, turn-execution streaming/pump/settlement/permission/
  question decisions, repository-import, GitHub review journal/automation/
  runner, turn-native-check, native-check registration/maintenance/revoke/passive-route,
  webhook delivery/settings, Slack adapter,
  workspace team directory/membership/invite/join/role/route/index decisions,
  alert source fan-out cap/concurrency/validation/legacy/aggregate decisions,
  conversation readiness, control-plane and conversation-automation decisions
  now run in Blood alongside accounting and reservations; `recovery-actions`
  is covered by `recovery_actions.blood`. GitHub review preview, Worker routing,
  authentication, settings and provider channels also use Blood plans.
  Transport parsing, SDK schema declarations and some host guards remain in TypeScript.

## Build and test

Verified toolchain: Blood 0.0.22 (`https://github.com/anomalyco/blood`) and
Clang 16+ for the compiler's native tools. On this machine Blood is installed at
`~/.blood/bin/blood`.

```sh
export PATH="$HOME/.blood/bin:$PATH"
BLOOD_DB=$(mktemp -d) || exit 1
export BLOOD_DB
(cd blood && blood load .)
bun run build:blood     # blood build aboiteau.backend.main --target wasm32-unknown-unknown --emit cdylib
bun run test:blood      # blood test in blood/backend (Blood's own suite)
bun run check:blood     # blood check + blood lint in blood/backend
rm -r "$BLOOD_DB" && unset BLOOD_DB
bun test tests runtime/opencode/secret-request/broker.test.ts # unit suite through the TypeScript wrappers
bun run test:workers    # workerd integration suite through the TypeScript wrappers
```

`build:blood` accepts `BLOOD_BIN` to point at another compiler binary. The
generated `blood/backend/aboiteau_backend.wasm` is committed so the normal
`typecheck`, `test` and `test:workers` commands do not require Blood. Re-run
`build:blood` after editing any `.blood` file.

## Verification record

Integrated commit `2365da89` on macOS arm64. The individual measurements below
were taken on their respective branches and can differ from this build.

| Check | Result |
| --- | --- |
| Blood build, check and lint | Passed, zero lint findings |
| Blood tests | 1,781 passed |
| Bun tests | 1,701 passed in 226 files |
| Workers integration | 1,221 passed in 168 files |
| Typecheck, quality and configuration | Passed |
| UI build and client bundle | Passed |

The package has 549 Blood files, including 254 test suites, and
186,922 lines. There are 2,576 `@export` declarations and 2,581
Wasm exports, including memory and runtime symbols. The artifact has zero imports.

Four suites (workspace access, turn reply delivery,
workspace checks and container image) ran separately with one worker. The
other files ran in batches of up to twelve with two workers. Timeouts were
unchanged. ESLint excluded only the three unrelated `.eval.*` snapshots.
Two independent clean builds with Blood 0.0.22 matched byte for byte.

The remaining inventory includes 18 TypeScript files (456 lines)
under `src/` outside the Blood directory without a direct Blood import. This is
a search aid: type declarations, runtime adapters and modules that delegate
indirectly are included. Some files with an import still contain decisions.

### Integration inventory

The branch started at `167dc34f`. Against `main` at `4749fd61`, a
three-way trial merge reported 168 conflicting paths, including 149
under `src/`. The results above apply to the migration branch alone.
Reconcile changes to the controller, Worker, CI, tests and quality
baselines before repeating the public contract comparison and full suite
against the integrated tree. Compare new exports against current main too.

The 18 files without direct Blood imports break down as follows under `src/`:

- `agent-providers`, `slack-policy` and `workspace-team` supply types.
- `agent-preferences`, `workspace-review`, `workspace-automation`,
  `github-review-preview-contract` and `slack-automation-destination-contract`
  expose paths, types, browser rules or public schemas. Keep the exported
  Slack Zod oracle for compatibility; the backend uses `destinationExpectation`.
- `slack-actor`, `provider-egress-entrypoint` and `workspace-egress-entrypoint`
  delegate verdicts or routing and perform logging, binding or fetch effects.
- `agent-tool-token`, `conversation/mutation`, `log`, `opencode` and
  `opencode-proxy` wrap hashing, transactions, native error conversion,
  logging, SDK calls and transport.
- `branch-status-app` registers MCP resources; `soul` contains prompt text.

A synthetic local Bun probe returned `true` from an isolated callback in
1,601 µs per call, including instance setup and wiping. Decoding and parsing
the same four bytes alone took 0.045 µs (median of seven batches, 30 and
100,000 calls respectively). Keep the single JSON decoder and both wipes.
The useful optimization target remains the number of private calls.

[CHS #371](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/371)
and [#395](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/395)
merged. Both offline subsets, manifests and licenses matched the combined
revision `9efa3f31b20a1a98c86a7612c085075f99f80471` byte for byte.

### Native writer, recovery and delivery verification

The build with SHA-256 `233aa654496b05713663366d8f101f611ee6fc99726444f16afb8e8238ca8070`
added 37 Wasm exports and preserved all prior names and kinds. Against
`d80fd24a`, 57 proof-store traces (including storage keys and ordering),
198 offline fixture cases and 440 issuer responses matched. Another 3,926
outbox comparisons covered equal timestamps, pruning, acknowledgements,
capacity and wake times. All 7,200 graph comparisons matched the original
object ID, size, depth, duplicate and path predicates. Proof bytes,
hashing and storage calls remain on the host. Blood supplies the ordered
chunk ranges, validation decisions and refusal messages. Saving and
reading a 1 KiB synthetic proof in memory took 200 → 236 µs median over
23 trials; 48 KiB took 2.05 → 1.65 ms and 500,000 bytes took 18.1 → 15.7 ms.
These local timings exclude durable storage latency.

Automation rule and delivery projections matched 2,890 comparisons. A
detached snapshot preserves getter order before removing private task text
or projecting delivery flags. On the small fixture, the delivery-capacity
check dropped from 1.88 ms to 7.5 µs; the rule-enabled check went from
3.5 to 5.2 µs. Full private projections still use isolated memory.
The lint allowance fell from 686 to 673 identities, and the 40-token
duplication ceilings fell from 28 to 27 clones and 244 to 237 lines.

### Runtime and validation follow-up

At `0574a85f`, the zero-import module was 19,484,165 bytes with 2,517 exports
(SHA-256 `2223eed1f0062c2ed36ed65fc3e5670c085faa7f953e9a84204975bfd21acdbc`).
Seven fresh Bun imports took 171.3 ms median (169.3–198.7 ms). Blood ran
1,744 tests and Bun ran 1,666 across 225 files. Workers passed 1,202 tests in 166 files. The workspace-checks run
logged two `Network connection lost.` exceptions while all 21 tests passed.
Lint identities dropped from 689 to 686 and the conversation
file limit from 467 to 464 lines.

The CHS encoding subset at `b1f7ef39bbf697d83cb582b4bb0c592bb9f5d975`
provides UTF-16 ordering. Differential checks covered 4,096 blocker lists,
428 busy/error traces, 2,018 trace IDs, 8,072 archive projections, 256
readiness results and 128 warm-runtime combinations. Median times in ns
before and after: trace 8.7 → 8.5, archive metadata 14.7 → 18.1, cached
readiness 77.7 → 35.2, suffix labels 56.2 → 63.2. Canonicalizing empty
and singleton lists improved from 31 to 16 and 49 to 9 ns. Restoring
the original JS strings by index preserves lone surrogates but costs more
for larger lists: 0.152 → 1.383 µs for five, 2.266 → 19.357 µs for 64.

The provider request, reply, prompt, history and response-message calls
previously retained input in shared memory. Private instances matched all
220 comparisons including refusals. Small-call medians rose from 1.7–9.9 µs
to 1.25–1.69 ms, including clearing the private memory. Completion projection
uses shape and numeric observations so tool arguments and model output stay
in JavaScript. MCP receipt projection keeps extensions in their original
order and excludes `__proto__` at both levels. The SDK output schemas remain
available to clients. Wire-format projection, exported Zod schemas, Unicode
regex observations and Intl timezone probes still run on the host.

The validation tranche passed 1,758 native tests, 1,683 Bun tests across
225 files, and 88 focused Workers tests across 11 files. Configuration,
browser bundle, typecheck and quality passed. The zero-import artifact
had 2,536 exports, 19,590,240 bytes and SHA-256
`7bcd69daf7f4ac9df4d43223f087b3a947703cfb19fbed8255c4134430c87d85`.
Differentials against `0574a85f` matched 1,233 daily rule cases, 1,732
quota cases, 933 completions, 408 protocol requests and 100 MCP receipts.
Zod 4.6.7 counts Unicode code points for string limits. String iteration
keeps those limits in the standalone controller without a Zod dependency.
Transfer storage, offer and result projections that handle private text
now use short-lived instances. The provider isolation rerun measured
1.90–2.11 ms under concurrent verification load.

The next build added the branch grant limit, expiry and membership status
plan, objective slot and refusal checks, and the automation timing schema
and receipt mappings. It passed 1,760 native tests, 1,689 Bun tests across
226 files, 64 Workers tests across ten files and 420 timing comparisons.
The webhook test deliberately faulted a receipt write. Typecheck and quality
passed. The compiler found all 1,904 original exports; its mismatch list
gained no new symbol names. The seven follow-up structural checks passed.

Webhook creation previously left the generated secret and credential path
in the reusable instance. Settings, signed payload, and stored automation
calls now use private instances where those values or private task text can
appear. In 675 comparisons across 45 calls, results and refusals matched
the reusable ABI. Small delivery-capacity probes increased from 2.5 µs to
1.52 ms and settings application from 10.3 µs to 1.31 ms. This is a per-call
cost, including wiping parser memory. The focused webhook suite passed
11 Bun tests and 35 Workers tests across four files.

The calendar and provider policy follow-up matched 576 schedule comparisons
(including the sequence of Intl observations), 2,184 message-schema results
and 408 provider requests. Cases included the skipped day in Apia, the
half-hour transition on Lord Howe Island and the Toronto fold. Alternating
50 batches of ten local calls gave medians of 448.8 → 457.9 µs on an ordinary
Toronto date and 422.7 → 431.4 µs across the autumn fold. Blood chooses
which offset to try and when to stop. JavaScript retains native timezone
observations, Date round trips and RegExp coercion. Provider schemas use
a cached descriptor so the controller never imports Zod to load the portal.

### Public contract follow-up

Against `167dc34f`, the compiler found all 1,904 exports across 331 original
TypeScript files. Restored literal, tuple, predicate, parameter and method
return types. Separate class declarations with private members cannot be
compared directly: seven public member comparisons still failed assignability
despite identical printed signatures. This check does not prove full equivalence.
All 53 checked runtime constants and tables matched the original types.
The descriptor adapter again shares objects and preserves ordinary property
lookup, including undefined for unknown jobs. All 86 descriptor and reverse
lookup comparisons matched. The tenancy guard now checks direct use of the
Blood seed getter as well as literal paths. The follow-up tests are separate
from the full suite above.

### Stow RC5 qualification

[RC5](https://github.com/chester-hill-solutions/stow-s3/releases/tag/0.5.0-rc.5)
closed [#210](https://github.com/chester-hill-solutions/stow-s3/issues/210)
with checkpoint compatibility and an offline conversion command. Keep
0.4.4 pinned: existing stores require conversion on a separate working copy.
No existing store was migrated. Both Linux archives matched the published
checksums. Executable SHA-256:

- ARM64: `72a21ec32c0ee99477b06787db4ef1622e0ed5a5cb9de5f73f791cdbcadc8a26`
- AMD64: `23f5b97dca53918d9252d559234f0cca21dd667b6f3014c95dece4b771d16950`

With ARM64 Bun 1.4.5, both executables passed fresh prepare, readiness,
signed import, restart, secret rotation, retry, conflicting root refusal
and shutdown on isolated tmpfs. The AMD64 executable ran under emulation.
Emulated AMD64 Bun rejected both `ca1717a5` and `c0fcdaf8` at the same
`v128` local in function 50. A minimal SIMD probe crashed Bun 1.4.5 under
QEMU, which reported no AVX support.

Native Linux x86-64 (AVX2, Docker 29.7.2) passed at `dd03d10e`. Bun
1.4.5 imported the committed backend, ran the 4 MiB graph predicate and
reported zero imports and 2,581 exports. The Dockerfile build used the
tracked source tree with the optional Crab binary absent. Both images
passed the same 28 checks in `scripts/smoke-container.sh --existing-image`,
including native readiness, S3/file round trips, checkpoint and cold restore,
identity preservation, account seeding and startup serialization.

| Stow | Image bytes | Local Docker image ID (SHA-256) |
| --- | ---: | --- |
| 0.4.4 | 213,839,684 | `2dd4924f1170a057b3e6ed06ce116d87da5dec58a4b858425f7ec526b4916a69` |
| RC5 | 216,825,986 | `153c7027d87fc53cbf3225e8cd4ff74f3af1191f1dcc8fd5b1b1707f0263f217` |

The RC5 image replaced only the Stow executable in the stable image.
The temporary smoke script changed only the expected executable digest.
Each run used its own disposable stores and restored its own archives.
### Cross-version controller and offline migration rehearsal

At `62cbe3c3` on native AMD64, two runs of the smoke fixture changed
the recipient image and expected binary digest at cold restore. The
0.4.4 source stopped before recovery. Both runs restored its workspace
and state archives to fresh RC5 containers, wrote a new marker and
captured a second pair of archives. Fresh RC5 and 0.4.4 recipients each
restored the second pair, including the marker. Each recipient survived
SIGKILL and restart with the original workspace ID, file and S3 bytes
and content type. In both runs a fresh 0.4.4 recipient restored the
original pair without the later marker. Both original archive hashes
matched before and after rollback. These were local, sequential tests.

Separately, a disposable AMD64 filesystem store contained a 1,048,832-byte
binary object and a pending upload with one part. After stopping 0.4.4,
RC5 ran `migrate --from copy --to converted` on a copy in a private
directory. Signed reads on the read-only Blood destination and a fresh
read-only 0.4.4 rollback copy matched object bytes, SHA-256 response
header, ETag, content type, custom metadata, part number, size and ETag.
All original backup files retained their hashes.

Keep the stable pin pending release and a per-store eligibility review.
[RC5 restrictions](https://github.com/chester-hill-solutions/stow-s3/releases/tag/0.5.0-rc.5)
exclude capacity bindings, guarded saves, retained receipts and recovery
holds. Each framed record or part must fit in 512 MiB. Never convert or
roll back in place. Preserve later writes for reconciliation. The
workspace archive test does not establish filesystem format compatibility.
No production data, remote R2 restore or live cutover was tested.

The controller invokes `workspace prepare` and `workspace serve`.
Restore its paired workspace and state archives together; never point
the filesystem converter at these archives. Separately, the managed
importer in `scripts/managed-stow.ts` can run a persistent filesystem
store. Inventory each such scope and its authority records before
conversion. Verify deployed image digests and rehearse recovery from
representative R2 copies before authorizing a production change.

On Linux ARM64, a disposable 0.4.4 filesystem store held one binary
object with custom metadata and one pending multipart upload. With all
processes stopped, RC5 converted a separate copy to a new sibling directory.
Read-only signed requests verified object bytes, ETag, content type, custom
metadata and the pending part number and ETag. Starting 0.4.4 read-only
on another copy of the untouched backup reproduced the same results.
No live store was involved. This does not qualify guarded or capacity-bound
stores.

## Performance

Measured on 2026-12-22 with Bun 1.4.4 on macOS arm64 (Apple silicon),
comparing each Blood-backed module with the original TypeScript from `git show
HEAD~1:src/<module>.ts`, in the same process, after warm-up. `us/op` is
microseconds per call; smaller is faster. Ratios below `x1` mean Blood is faster.

### After the boundary fix

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `budgetExceeded(5.01, 5)` | 0.014 us | 0.014 us | 0.96x |
| `nextBudgetReset(now)` | 0.051 us | 0.007 us | 0.14x |
| `retryAfterSeconds("3600", 30)` | 0.021 us | 0.098 us | 4.6x |
| `decideContainerLease` | 0.085 us | 0.711 us | 8.3x |
| `queueCapacity("7")` | 0.008 us | 0.014 us | 1.7x |
| `isCapacityRejection` | 0.168 us | 0.317 us | 1.9x |
| `parseCron("*/15 9 * * 1-5")` | 3.964 us | 2.969 us | 0.75x |
| `parseCron(...).matches(date)` | 0.034 us | 0.016 us | 0.47x |
| `internetHostname("API.Example.COM.")` | 0.210 us | 0.325 us | 1.6x |
| `parseInternetPolicy(filtered)` | 0.569 us | 1.854 us | 3.3x |
| `allowsInternetHost` | 1.198 us | 1.870 us | 1.6x |
| `slackActorVerdict` | 0.057 us | 0.474 us | 8.3x |
| `approvalVerdict` | 0.052 us | 0.490 us | 9.4x |
| `evaluateAlerts` | 0.291 us | 2.269 us | 7.8x |
| `recommendModel` | 0.017 us | 0.608 us | 36x |
| `findModel` | 0.047 us | 2.155 us | 46x |
| `groupByProvider` | 0.115 us | 2.724 us | 24x |
| `parseWorkOrder` | 0.237 us | 0.922 us | 3.9x |
| `workOrderPrompt` | 0.130 us | 0.798 us | 6.2x |
| `isSlowSubscriber` | 0.003 us | 0.014 us | 4.4x |
| `formatSse` | 0.053 us | 1.101 us | 21x |
| `turnMessages` (40 messages) | 0.117 us | 29.2 us | 249x |
| `latestAssistantReply` (40 messages) | 0.604 us | 41.4 us | 69x |
| `lastTurnPair` (40 messages) | 0.311 us | 42.7 us | 138x |
| `isSettled` (40 messages) | 0.221 us | 43.3 us | 196x |
| `turnFailure` (40 messages) | 0.329 us | 41.5 us | 126x |
| `durableUsageEvent` | 0.265 us | 3.715 us | 14x |
| `reconcileUsageCost` | 0.142 us | 2.656 us | 19x |
| `parseGitHubReviewEvent` | 0.267 us | 9.263 us | 35x |
| `matchGitHubReview` | 0.093 us | 2.414 us | 26x |
| `safeArchiveMembers` | 0.218 us | 0.223 us | 1.0x |
| `linkStaysInside` | 0.008 us | 0.134 us | 17x |
| `settlementStatus` | 0.026 us | 1.890 us | 73x |
| `constantTimeEqual` | 0.010 us | 0.122 us | 12x |
| `checkedEditText` | 0.066 us | 0.228 us | 3.4x |
| `isTurnModel` | 0.013 us | 0.348 us | 26x |
| `printable` | 0.026 us | 0.093 us | 3.5x |
| `createSseParser` feed | 0.300 us | 1.132 us | 3.8x |

### The conversation poll path (batched crossing)

The conversation poll needs the reply, settlement, failure and latest tool activity
from one message list. Before the fix that was four separate JS->wasm calls, each
re-serialising the list and building a Blood JSON DOM. Now one
`observeTurnMessages` call computes all four in a single pass over a Cursor.

| Messages | TS (4 helpers) | Blood (4 separate calls) | Blood (1 batched call) |
| ---: | ---: | ---: | ---: |
| 40 | 2.2 us | 166.6 us | 54.3 us |
| 80 | 3.8 us | 323.5 us | 113.1 us |
| 200 | 12.5 us | 813.3 us | 286.3 us |
| 500 | 25.0 us | 1954.4 us | 742.7 us |

### What changed in the boundary fix

| Before | After |
| --- | --- |
| Every JSON call built a `std.json.Value` DOM in Blood | `messages`, `models` and `formatSse` read JSON with zero-allocation `std.json.Cursor`; `std.json.Cursor` field order puts scalar query fields before the message array |
| `json_get` cloned the whole object before reading one property | `json_get` uses `get_view` and clones only the matched value; `messages` compares `type`/`id` on raw bytes |
| `cron.matches` re-parsed the expression string on every date check | `cron_parse` returns month/day/week bit masks; `matches` passes scalars only |
| `models` re-stringified the static catalogue on every call | The catalogue JSON is cached once in TypeScript; Blood reads it with Cursor |
| The poll made four Blood calls (reply, settled, failure, tool activity) | One `messages_observe` Blood call returns all four |
| `formatSse` parsed and re-encoded the event JSON | Cursor reads the wrapper and reuses the original event JSON bytes as `data` |

Across the optimization passes (first DOM-based port -> final):

- `cron matches`: 1.258 us -> 0.016 us
- `recommendModel` / `findModel` / `groupByProvider`: 6.217 / 8.186 / 9.216 us -> 0.608 / 2.155 / 2.724 us
- `evaluateAlerts`: 8.536 us -> 2.269 us
- `durableUsageEvent`: 10.410 us -> 3.715 us
- `parseGitHubReviewEvent`: 32.702 us -> 9.263 us
- `turnMessages` (40 messages): 62.591 us -> 29.248 us
- 40-message poll path: 4 separate Blood helpers 166.6 us -> 1 batched Blood call 54.3 us
- 500-message poll path: 4 separate Blood helpers 1954.4 us -> 1 batched Blood call 742.7 us

### Batch of modules added after the boundary fix

Same method (warmed, same process, Blood via wasm vs original TS from `HEAD`):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `parseOperatorReconciliationProposal` | 1.461 us | 15.083 us | 10.3x |
| `canonicalOperatorReconciliationProposal` | 0.731 us | 9.853 us | 13.5x |
| `canonicalOperatorQuiescenceProof` | 0.197 us | 1.434 us | 7.3x |
| operator key builders | 0.154 us | 1.179 us | 7.7x |
| `parseTriage` | 1.096 us | 5.719 us | 5.2x |
| `verifySections` | 0.142 us | 1.690 us | 11.9x |
| `renderTriageComment` | 0.789 us | 3.378 us | 4.3x |
| `shouldSuggest` | 0.009 us | 1.424 us | 161x |
| `priorityVariables` | 0.055 us | 2.296 us | 42x |
| `prepareSlackReplySegments` (small) | 0.480 us | 1.585 us | 3.3x |
| `prepareSlackReplySegments` (fenced ~7 KB) | 14.136 us | 71.770 us | 5.1x |
| `prepareSlackReplySegments` (wide ~12 KB) | 15.453 us | 125.872 us | 8.2x |
| `isRetryableTurnFailure` | 0.403 us | 1.109 us | 2.8x |
| `turnRetryReason` | 0.028 us | 0.431 us | 15.5x |
| `turnRetryDelay` | 0.008 us | 0.013 us | 1.7x |
| `turnRetryStatus` | 0.048 us | 1.507 us | 31.5x |

### Wave added on 2026-12-23 (Slack, workspace, evidence, tenancy, forms, settings, recovery, turns)

Same method: warmed, same process, Blood via wasm versus the original TypeScript
from `git archive HEAD` (the fork commit before this wave). Outputs were compared
with deep equality; JSON-serialized outputs match exactly. The only raw-object
differences were `newTurn`'s random UUID (expected) and own `undefined`
properties that JSON omits (for example `turnID: undefined` after a terminal
turn and absent optional question fields). Ratios above 1 mean Blood is slower;
the absolute cost is the wasm JSON boundary.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `parseSlackCommand` | 0.150 us | 0.560 us | 3.73x |
| `cleanArg` | 0.088 us | 0.239 us | 2.70x |
| `relativeTime` | 0.025 us | 0.666 us | 26.72x |
| `modelSuggestions` | 0.351 us | 4.934 us | 14.04x |
| `formatModelList` | 1.615 us | 5.740 us | 3.55x |
| `formatSessionList` | 1.926 us | 7.345 us | 3.81x |
| `resolveSessionChoice` | 0.099 us | 3.521 us | 35.72x |
| `assessObjectiveEvidence` (stale + recheck) | 2.885 us | 20.021 us | 6.94x |
| `workTurnPath` | 0.304 us | 0.441 us | 1.45x |
| `workTurnURL` | 0.604 us | 0.787 us | 1.30x |
| `readWorkTurnLink` | 0.459 us | 0.567 us | 1.23x |
| `limitFor` (matched path) | 0.059 us | 0.322 us | 5.46x |
| `limitFor` (default path) | 0.168 us | 0.204 us | 1.21x |
| `parsePublicationRequest` | 3.763 us | 6.050 us | 1.61x |
| `repositoryIdentity` | 0.031 us | 0.685 us | 22.14x |
| `parseWorkspaceRepositorySelection` | 0.387 us | 2.610 us | 6.74x |
| `parseWorkspaceRepositoryBinding` | 0.532 us | 7.060 us | 13.27x |
| `validateSettings` | 0.481 us | 15.711 us | 32.66x |
| `normalizeSettings` | 0.115 us | 17.465 us | 151.82x |
| `attachConnections` | 0.648 us | 13.084 us | 20.20x |
| `describeForm` | 2.922 us | 6.086 us | 2.08x |
| `formButtons` | 0.222 us | 6.638 us | 29.85x |
| `parseFormAnswer` (single field) | 0.300 us | 5.667 us | 18.88x |
| `parseFormAnswer` (multi-field) | 0.517 us | 5.374 us | 10.40x |
| `buildPermissionRules` | 1.541 us | 10.458 us | 6.78x |
| `composeReviewEvidence` | 7.779 us | 24.304 us | 3.12x |
| `formatReviewEvidenceComment` | 2.660 us | 25.828 us | 9.71x |
| `conversationKey` | 0.037 us | 1.346 us | 36.07x |
| `parseConversationKey` | 0.095 us | 0.713 us | 7.51x |
| `selectAgents` | 0.288 us | 3.459 us | 12.02x |
| `parseWorkspaceCheckRequest` | 1.115 us | 6.431 us | 5.77x |
| `parseWorkspaceCheckIntent` | 2.636 us | 18.474 us | 7.01x |
| `parseWorkspaceCheckLocalReceipt` | 4.573 us | 46.650 us | 10.20x |
| `formatWorkspaceReviewSummary` | 19.566 us | 58.250 us | 2.98x |
| `workspaceReviewSummaryFilename` | 0.058 us | 0.676 us | 11.72x |
| `statusDocument` | 0.273 us | 0.502 us | 1.84x |
| `isTerminalTurn` | 0.014 us | 0.319 us | 22.27x |
| `retainTurns` | 0.953 us | 9.573 us | 10.05x |
| `publicTurn` | 0.602 us | 8.715 us | 14.48x |
| `waitingKey` | 0.086 us | 5.283 us | 61.39x |
| `transitionedTurn` | 0.229 us | 14.032 us | 61.32x |
| `hasInterruptionEvidence` | 0.025 us | 6.167 us | 251.18x |
| `projectQuestions` | 0.727 us | 13.091 us | 17.99x |
| `turnProgress` | 0.270 us | 7.565 us | 28.03x |
| `conversationProgress` | 4.595 us | 8.941 us | 1.95x |
| `recoveryRequest` | 0.135 us | 1.419 us | 10.53x |
| `recoveryQueueSummary` | 0.072 us | 3.137 us | 43.46x |
| `classifyRecovery` | 0.174 us | 4.332 us | 24.86x |
| `parseCommitRequest` | 0.996 us | 3.144 us | 3.16x |
| `parseRuntimeUpgradePending` | 0.560 us | 13.305 us | 23.74x |

`prepareSlackFormAnswer` and other non-listed helpers follow the same boundary cost. The
slowest measured new call is `formatWorkspaceReviewSummary` at about 58 us;
most calls are 0.2–20 us.

### Turn-list batching and stdlib DRY

`turnList` originally performed a `reconcileLostQueueTurn` and `publicTurn` Blood call
for every listed turn, each serializing the whole conversation state. It now makes
one `turn_list_view` Blood call that returns progress plus projected turns, and
`public_turn` builds its top-level JSON through `std.json.ObjectBuilder` instead of
re-copying the growing object for every field.

Measured median of 9 trials, warmed, Bun 1.4.4:

| `turnList` size | Pre-Blood TS (16459bc5) | First per-turn Blood port | Batched final Blood |
| --- | ---: | ---: | ---: |
| 5 turns | 16.5 us | 187.9 us (single trial) | 84.2 us |
| 20 turns | 19.5 us | 899.8 us (single trial) | 168.3 us |
| 50 turns | 14.8 us | 1,595.9 us (single trial) | 246.5 us |

The batched projection is 6.5–7.5x faster than the first Blood port, with identical
JSON output at every size. It remains 5–17x slower than in-process TypeScript
because each Blood call still parses the state JSON; the absolute cost is about
0.25 ms for a 50-turn state.

The DRY refactor that replaced local hex/form-urlencoded helpers with Blood stdlib
helpers also improved the affected paths (final wasm vs pre-DRY commit `f6ab7bc7`,
warmed, same process):

| Operation | Before DRY | After DRY | Improvement |
| --- | ---: | ---: | ---: |
| `parseInteractionBody` (form decode) | 2.694 us | 1.806 us | 1.49x |
| `safeDecode` (hex table) | 0.363 us | 0.315 us | 1.15x |
| `relativeTime` (`std.f64.round`) | 0.763 us | 0.641 us | 1.19x |
| `workspaceControlEventKey` (`std.enc`) | 0.589 us | 0.560 us | 1.05x |

Upstream Blood stdlib helpers reused instead of local copies: `std.enc.HEX_VALUES`,
`std.enc.hex_nibble`, `std.enc.is_lower_hex_byte`, `std.enc.hex_digit_upper`,
`std.enc.push_percent_decode_form_lossy`, `std.text.is_ascii_hexdigit`,
`std.f64.round`, `std.url.encode_form`, `std.crypto.sha256`/`std.enc.hex_32`
(recovery snapshot IDs, covered by known-digest tests), and `std.utf16`.

Packageable/upstream candidates still app-local: JS `Number()` parsing and
ECMAScript `Number::toString` formatting in `slack_forms.blood`; Unicode Cc/Cf
classification in `repository_inspection.blood`; generic JSON helpers now in
`abi.blood` (`json_get`, `number_as_f64`, `json_truthy`, `hex_value_any_case`,
`hex_value_lower`). No shared CHS package currently provides Blood/wasm ABI
helpers; the packageable boundary is the Blood standard library.

### Wave added on 2026-12-23 (agent policy, Slack workspace commands, branch grants, workspace checks, setup reports)

Same method: warmed, same process, Blood via wasm versus the original TypeScript
from `git archive HEAD` (the fork commit before this wave). Outputs were compared
with deep equality; JSON-serialized outputs match exactly. Ratios above 1 mean
Blood is slower; the absolute cost is the wasm JSON boundary.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `defaultSettings` | 0.084 us | 9.399 us | 112.42x |
| `withAgentBounds` | 0.235 us | 33.223 us | 141.12x |
| `withOperatorBounds` | 0.595 us | 49.840 us | 83.71x |
| `parseOwnerPolicy` | 1.034 us | 8.106 us | 7.84x |
| `changedPolicy` | 0.298 us | 6.172 us | 20.74x |
| `decodeSlackCommandEntities` | 0.191 us | 0.785 us | 4.10x |
| `workspaceProjectSetupInventory` | 12.055 us | 4.528 us | 0.38x |
| `isWorkspaceProjectSetupArgv` | 0.247 us | 0.808 us | 3.27x |
| `sameProjectSetupInventory` | 0.044 us | 1.640 us | 36.84x |
| `isWorkspaceOfflineSetup` | 0.058 us | 0.554 us | 9.47x |
| `branchScope` | 55.814 us | 19.176 us | 0.34x |

The larger JSON documents (settings, agent bounds, project setup inventory) pay
the expected serde-style boundary cost; the inventory sort and `branchScope`
SHA-256 are about 2.6–2.9x faster inside Blood than the JavaScript sort and
WebCrypto paths. The less frequent calls stay well below 0.1 ms per call.

### Wave added on 2026-12-23 (accounting, reservations, GitHub review, turn observation)

Same method: warmed, same process, Blood via wasm versus the original TypeScript
from `git archive HEAD` (the fork commit before this wave). Outputs matched with
deep equality. Ratios above 1 mean Blood is slower; the absolute cost is the
wasm JSON boundary.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `projectTurnObservation` | 0.165 us | 6.818 us | 41.45x |
| `assertAccountingPolicy` (healthy) | 0.242 us | 4.741 us | 19.57x |
| `parseGitHubReviewProviderConfig` | 0.393 us | 3.766 us | 9.58x |
| `gitHubReviewUsageCost` | 0.234 us | 3.838 us | 16.39x |
| `parseReserveUsageInput` | 0.124 us | 1.232 us | 9.90x |
| `positiveUsageAmount` | 0.044 us | 0.662 us | 15.16x |
| `reservationRetirementKey` | 0.115 us | 1.203 us | 10.50x |

The full reservation flow now crosses the ABI three times (prior, rows,
final), preserving the storage read order and list-cap checks while keeping
decisions in Blood. These are low-frequency paths; the largest measured call is
`projectTurnObservation` at under 7 us.

### Wave added on 2026-12-23 (provider protocol, objective context and authority)

Same method: warmed, same process, Blood via wasm versus the original TypeScript
from `git archive HEAD` (the fork commit before this wave). Outputs matched with
deep equality. Ratios above 1 mean Blood is slower; the absolute cost is the
wasm JSON boundary.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `responseMessages` | 0.167 us | 5.562 us | 33.22x |
| `completeHistory` | 0.181 us | 6.006 us | 33.23x |
| `agentPrompt` | 0.228 us | 3.451 us | 15.11x |
| `validTimeline` | 0.145 us | 1.504 us | 10.40x |
| `objectiveMessageDigest` | 31.535 us | 17.446 us | 0.55x |
| `exceedsObjectiveBudget` | 0.045 us | 0.193 us | 4.29x |
| `decideObjectiveAuthority` | 194.910 us | 188.292 us | 0.97x |

The objective decision path remains a single asynchronous call path around the
same branch/fingerprint work, with pure reasons and budget rules in Blood; the
mailbox digest avoids WebCrypto setup overhead inside Blood and is about 1.8x
faster.

### Wave added on 2026-12-23 (agent-name quota, scheduler policy)

These two TypeScript modules could not be imported in a Bun benchmark because
the old scheduler pulls `cloudflare:workers` telemetry and the old quota route
pulls Worker/DO host types at module load. The Blood calls were measured directly
against the same wasm module (warmed, 2,000 iterations):

| Operation | Blood via wasm |
| --- | ---: |
| `agentNameQuotaView` | 17.890 us |
| `agentNameQuotaMutate` | 12.418 us |
| `jobFailureReason` | 4.530 us |
| `schedulerObservationRetry` | 3.260 us |
| `schedulerOwnedWork` | 7.659 us |
| `schedulerNeedsObservation` | 2.440 us |
| `schedulerObservationHasWork` | 1.901 us |

All are low-frequency decision calls well below 0.02 ms. The pure paths are now
importable without hosting them on a Worker.

### Wave added on 2026-12-23 (usage-ledger decisions)

Same method: warmed, same process, Blood via wasm versus the original TypeScript
from `git archive HEAD` (the fork commit before this wave). Outputs matched with
deep equality. Ratios above 1 mean Blood is slower; the absolute cost is the
wasm JSON boundary.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `validUsageDate` | 1.242 us | 1.915 us | 1.54x |
| `highWaterUsage` | 0.190 us | 2.666 us | 14.04x |
| `usageCutoverReceiptKey` | 0.036 us | 0.428 us | 11.84x |
| `usageActualKey` | 1.299 us | 1.040 us | 0.80x |

The hot sourced-usage path now keeps all conflict, coverage and aggregate
decisions in Blood; the wrapper still owns the storage reads and bounded list
checks in their original order.

### Wave added on 2026-12-24 (objective mailbox decisions)

The old mailbox module is coupled to Durable Object/Worker host types, so the
Blood calls were measured directly against the wasm module (warmed, 2,000
iterations):

| Operation | Blood via wasm |
| --- | ---: |
| `objectiveMailboxReceipt` | 27.785 us |
| `objectiveMailboxAccess` | 4.112 us |
| `objectiveMailboxAccept` | 15.294 us |
| `objectiveMailboxDeliverPrecheck` | 7.038 us |
| `objectiveMailboxDeliverApply` | 8.928 us |
| `objectiveMailboxIncorporate` | 9.282 us |

All mailbox operations stay below 0.03 ms; the class still owns transactions,
authorization callbacks, zod validation and digest hashing.

### Wave added on 2026-12-24 (provider request normalization)

Same method: warmed, same process, Blood via wasm versus the original TypeScript
from `git archive HEAD` (the fork commit before this wave). Outputs matched with
deep equality.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `normalizeProviderRequest` (chat model) | 9.670 us | 11.825 us | 1.22x |

The normalization path remains a single low-cost cross; zod parsing, request
size limits, Response errors and replay/stream replies stay in TypeScript.

### Wave added on 2026-12-24 (provider reply and stream construction)

Same method: warmed, same process, Blood via wasm versus the original TypeScript
from `git archive HEAD` (the fork commit before this wave). Status, headers and
body text matched for JSON and streaming replies.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `serializeProviderReply` (Responses JSON) | 2.763 us | 10.530 us | 3.81x |

Chat completion and sequenced Responses event streams are constructed in Blood;
the response-body text is byte-identical. The wrapper still owns Response
headers/status and network transport.

### Wave added on 2026-12-24 (conversation-usage replay decisions)

The old usage module is coupled to the OpenCode client/store/settings host, so
the Blood calls were measured directly against the wasm module (warmed, 2,000
iterations):

| Operation | Blood via wasm |
| --- | ---: |
| `usageExecutionTerminal` | 9.634 us |
| `usageReplayPlan` | 23.535 us |
| `usageCursorDecision` | 6.523 us |
| `usageTerminalProof` | 2.978 us |

All replay decisions stay below 0.025 ms; the class still owns network/log
iteration, storage patches, report requests and error classes.

### Wave added on 2026-12-24 (ledger cutover snapshot assembly)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD` using an identical mock transaction and fixed clock; the
returned snapshot (rows, blockers, legacy rows, holds and snapshot ID) matched
exactly.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `readUsageCutoverSnapshot` | 50.282 us | 55.739 us | 1.11x |

Row filtering/normalization, blocker and legacy-row projection, and reservation
hold validation/assembly now run in Blood; storage scans, canonical snapshot
hash input and SHA-256 stay in TypeScript.

### Wave added on 2026-12-24 (conversation session lifecycle decisions)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD`; returned sessions, titles, model calls, state patches and
created-session calls matched exactly.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `parseModelRef` | 0.202 us | 1.530 us | 7.57x |
| `ConversationSessions.ensure` (new session) | 3.839 us | 4.732 us | 1.23x |
| `ConversationSessions.ensure` (reused session) | 1.500 us | 2.425 us | 1.62x |

Model planning/validation, title normalization, session lookup classification,
retention gating, baseline selection and replacement reset projection now run in
Blood; OpenCode HTTP calls, storage patches and logging stay in TypeScript. The
largest relative regression is the tiny model-reference parser (about 1.3 us
added per call); full `ensure` paths stay under 5 us with mocks.

### Wave added on 2026-12-24 (conversation cleanup-usage decisions)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD` with identical mocked usage/store dependencies; response
status and body, state patches, cleanup calls and telemetry matches matched
exactly.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `withCleanupUsage` (replay succeeds) | 1.658 us | 5.170 us | 3.12x |
| `withCleanupUsage` (session missing) | 3.501 us | 6.167 us | 1.76x |
| `withCleanupUsage` (replay failure) | 1.970 us | 5.965 us | 3.03x |
| `withCleanupUsage` (nonterminal execution) | 2.222 us | 6.689 us | 3.01x |

Replay planning, nonterminal execution detection and error response selection
now run in Blood; serialized usage access, storage patches, telemetry and the
exclusive cleanup callback stay in TypeScript. The path crosses the wasm
boundary twice, keeping each mocked cleanup under 7 us.

### Wave added on 2026-12-24 (idle-close policy)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD`; parse results, ineligibility reasons and the touched idle
record matched exactly.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `parseIdleCloseMs` | 0.064 us | 2.662 us | 41.38x |
| `ineligibleReason` | 0.013 us | 1.576 us | 125.68x |
| `ConversationIdleClose.touch` (mocked) | 5.329 us | 7.709 us | 1.45x |

Deployment parsing, state eligibility and deadline capping now run in Blood;
random UUID generation, storage transactions, job scheduling and runtime
orchestration stay in TypeScript. The first two functions are called only at
construction/close gates and were sub-0.1 us in TypeScript, so their large
ratios are fixed wasm crossings of about 1.5–2.7 us; the repeated `touch` path
stays under 8 us.

### Wave added on 2026-12-24 (final-reply outbox decisions)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD`; validation outcomes matched for 59 valid/invalid legacy,
prepared and malformed rows.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `ConversationFinalReplies.hasPending` (legacy row) | 1.398 us | 4.888 us | 3.50x |
| `ConversationFinalReplies.hasPending` (prepared row) | 1.451 us | 5.454 us | 3.76x |

Outbox validation, payload selection (including existing Blood segmentation),
source/owner fences and retry backoff now run in Blood; storage transactions,
hashing, Slack sends and the delivery loop stay in TypeScript. The measured
row path includes the mocked asynchronous storage read and stays under 6 us.

### Wave added on 2026-12-24 (native execution usage decisions)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD` with identical in-memory storage; record/get/getMany/charge
results, error messages, stored rows and write counts matched across the
differential scenario.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `NativeExecutionUsage.record` | 9.428 us | 25.998 us | 2.76x |
| `NativeExecutionUsage.get` | 4.616 us | 9.053 us | 1.96x |
| `NativeExecutionUsage.getMany` | 6.296 us | 11.562 us | 1.84x |
| `NativeExecutionUsage.charge` | 4.366 us | 13.502 us | 3.09x |
| `nativeExecutionCharge` | 0.102 us | 2.355 us | 23.05x |

Validation, merge/immutability, summary reads, dedupe and pricing now run in
Blood; storage transactions, batch reads and key formatting stay in TypeScript.
Record and charge cross the boundary twice; the tiny pure charge classifier was
0.1 us in TypeScript, so its large ratio is an absolute 2.3 us crossing.

### Wave added on 2026-12-24 (native-writer settlement decisions)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD`; intent digests, proof validation outcomes and errors,
measured samples, publish/discard payloads and Stow receipt classifications
matched across the differential scenarios.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `nativeWriterIntentSHA256` | 11.102 us | 17.173 us | 1.55x |
| `validateNativeWriterProof` | 8.256 us | 28.743 us | 3.48x |
| `nativeWriterUsageSample` | 7.599 us | 29.051 us | 3.82x |
| `settleNativeWriterProof` (publish) | 7.995 us | 35.472 us | 4.44x |
| `inspectNativeWriterSettlement` | 6.618 us | 33.583 us | 5.07x |

Intent hashing (including SHA-256), proof/edit validation, timing checks,
payload selection and receipt classification now run in Blood; Stow HTTP I/O,
`Uint8Array` materialization and orchestration stay in TypeScript. The proof
paths cross the wasm boundary multiple times (intent digest plus proof/edit
validation), staying under 36 us with the fixture.

### Wave added on 2026-12-24 (TurnNativeWriter state machine)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD` with identical mocked storage/options; unresolved-job
classification, claim outcomes/errors, stored row mutations and handoff fences
matched across the differential scenarios.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `hasUnresolvedJob` | 1.777 us | 8.602 us | 4.84x |
| `claim` (prepared handoff) | 4.164 us | 8.637 us | 2.07x |
| `handoffReady` | 0.682 us | 3.312 us | 4.86x |

Identity/handoff validation, handoff transitions/fences, claim decisions, pinned
row classification, stopped decisions and observation/result projection now run
in Blood; storage I/O, host dispatch/settle and grant checks stay in TypeScript.
The mocked paths stay under 9 us with two wasm crossings on the unresolved and
claim paths.

### Wave added on 2026-12-24 (Stow native-writer host decisions)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD` with identical mocked storage/options; config rejection,
start writes and cancellation outcomes matched across the differential
scenarios.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `StowNativeWriterHost.start` | 3.146 us | 3.682 us | 1.17x |
| `StowNativeWriterHost.cancelUnissued` | 3.314 us | 8.415 us | 2.54x |

Config/nonce/claim/machine validation, reservation/owner parsing, proof-row
classification, cancellation fences and settle gates now run in Blood; storage
transactions, Stow HTTP calls, snapshot verification and proof persistence stay
in TypeScript. `start` adds one config validation crossing; cancellation crosses
for claim and post-response checks.

### Wave added on 2026-12-24 (native-writer proof-store validation)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD` with identical in-memory storage; round-trip, cross-request,
bad-size, bad-request and oversized outcomes matched.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `readNativeWriterProof` | 38.188 us | 43.810 us | 1.15x |
| `saveNativeWriterProof` | 40.929 us | 37.673 us | 0.92x |

Reference validation now runs in Blood; chunk storage I/O, JSON serialization,
SHA-256, base64 and UTF-8/JSON codecs stay in TypeScript. Crypto and chunk work
dominate both paths, so the single validation crossing adds only a few
microseconds.

### Wave added on 2026-12-24 (recovery and missing-session decisions)

These modules depend on Worker-only telemetry imports in the original
TypeScript, so direct old/new micro-benchmarking under Bun was not possible;
behaviour is covered by the existing session-recovery integration tests and
the new Blood regression suite. Direct warmed wasm timings (2,000 iterations):

| Operation | Blood via wasm |
| --- | ---: |
| `recoveryOrphanFreeState` | 26.452 us |
| `recoveryMissingSessionPlan` | 22.183 us |
| `recoveryMissingSessionReport` | 5.974 us |
| `recoveryMissingSessionConstants` | 2.225 us |

Orphan projection, pending/permission filtering, settlement clear-operation
planning, public messages and report selection now run in Blood; storage
patches/transitions, runtime stop, lease release, logging and event emission stay
in TypeScript.

### Wave added on 2026-12-24 (native-check grant and admission decisions)

Warmed same-process comparison against the original TypeScript from
`git archive HEAD` with identical mocked storage/store/source dependencies and
a fixed clock. A 36-step differential scenario (reserve, replay, admission
lookup, pin, command, write grant, publication assertions, revocation, expiry
boundary, unavailable-writer and bad-admission failures) and 14 parser cases
matched exactly, including stored grant field order, error messages and frozen
path arrays.

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `parseNativeCheckGrant` | 0.612 us | 2.012 us | 3.29x |
| `hasAdmissionGrant` | 0.223 us | 5.469 us | 24.48x |
| `pinnedRequestID` | 0.271 us | 5.192 us | 19.19x |
| `reserveAdmission` (replay) | 9.807 us | 19.687 us | 2.01x |
| `command` (pinned) | 15.778 us | 31.126 us | 1.97x |
| `writeGrant` (pinned) | 17.114 us | 32.410 us | 1.89x |
| `assertPublication` | 3.766 us | 20.382 us | 5.41x |
| `assertWritePublication` | 4.952 us | 23.115 us | 4.67x |
| `revoke` (already stamped) | 0.895 us | 5.542 us | 6.19x |

Grant parsing, stored-path canonicality, admission/replay matching, scope
assertions, pin/owner/authority fences and revocation decisions now run in
Blood; storage transactions, clocks, repository receipt validators, source head
I/O and the denied-error class stay in TypeScript. The tiny read-only checks
cross the wasm boundary two or three times and stay around 5–6 us; the full
command/write/publication paths cross more times and stay around 20–33 us with
the mocked fixture.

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

### Wave added on 2026-12-25 (conversation Internet start/change decisions)

A 108-scenario differential run compared the archived `git archive HEAD`
`src/conversation/internet.ts` (imports rewritten to this checkout's modules)
with the Blood-backed wrapper in the same Bun process using mocked container
handlers/inspect/intercepts, Durable Object exports, settings/platform/container
read seams and ordered effect logs. Returned start options/identities, field
order, errors and effects matched exactly (0 diffs) across workspace/provider
account/broker/malformed keys and getter reads, on/off/filtered/invalid
settings, browser required/optional/stripped/no-env/empty-env cases, native
support and hosted/inspect/intercept/handler failures, broker
token/policy/handler/intercept precedence, filtered HTTPS/HTTP/handler throws,
restricted/filtered existing labels/entrypoints, policy-change and
running-inspect/match/mismatch/invalid-policy/throwing provenance, and
`internetChanged`/`assertWarmInternet` changed/unchanged/restart-error paths.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `conversationInternetKeyPlan` (workspace) | 1.383 us | `conversationInternetBrowserPlan` (strip) | 3.379 us |
| `conversationInternetSupportGate` (ok) | 0.722 us | `conversationInternetStartupPlan` (filtered) | 2.164 us |
| `conversationInternetFilterPlan` (ok) | 0.945 us | `conversationInternetBrokerGate` (ok) | 1.128 us |
| `conversationInternetBrokerVerifyGate` (ok) | 0.591 us | `conversationInternetRunningGate` (inspect) | 0.781 us |
| `conversationInternetRunningVerify` (hash) | 0.747 us | `conversationInternetLabelMismatch` (match) | 0.944 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `workspaceStartupOptions` (unrestricted) | 5.905 us | 5.773 us | 0.98x |
| `internetChanged` (off, not running) | 9.136 us | 11.415 us | 1.25x |
| `assertWarmInternet` (off, matching) | 12.361 us | 13.069 us | 1.06x |

Workspace/provider-account/broker key classification, external-browser
required gate and ordered env key stripping, native container support gate,
startup broker/unchanged/restricted branch selection with off-mode detection
and filtered CA entrypoint, filtering/broker error precedence and ordered
effect plans, broker policy-change gate, running-policy inspect/hash/verify
gates and strict label-mismatch comparison now run in
`conversation_internet.blood`. TypeScript retains Durable Object
exports/container/handler reads and I/O, settings reads, `internetPolicy`
validation, `policyHash`/`sha256Hex` crypto, start-option object
construction/identity, error throws and async orchestration. Reused instead of
duplicating: `tenancy.blood` `parse_conversation_key_text` and
`conversation_key_value`, `images.blood` `broker_turn_key`,
`internet_policy.blood` policy types and `abi.blood` JSON/UTF-8 helpers. The
module adds no top-level wasm initialization.

Verification for this wave: `bun run build:blood` produced 15,770,517 bytes
(sha256 `b8cd5b00b506dc929c5bb43ed44318f6b265ee733a99f7d910f4a4ebd8677b17`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,222 tests (10 new); targeted `bunx vitest run
test/workspace-egress.test.ts test/internet-policy.test.ts` passed 10 tests /
2 files; `bun test tests` passed 1,406 tests / 185 files; `bun run
typecheck`, `bun run check:quality`, `bun run check:config` and `bun run
build:ui && bun run check:client-bundle` exited 0; `bun run test:workers` was
left to parent integration.

### Wave added on 2026-12-25 (runtime use/exclusive gate decisions)

A 504-scenario differential run compared the archived `git archive HEAD`
`src/conversation/runtime-gate.ts` with the Blood-backed wrapper in the same
Bun process under identical mocked operation timelines (deferred resolve/reject,
synchronous return, synchronous throw, snapshots after every call and flush, and
seeded random sequences of 8–35 concurrent calls). Getters (`activeUses`,
`exclusivePending`, `activityEpoch`), waiter start order, promise settlement
order, return values, rejection messages and synchronous state observations
matched exactly (0 diffs); every random trace ended drained at
`0/0` active uses and pending writers.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `runtimeGateAcquire` (use immediate) | 1.806 us | `runtimeGateAcquire` (use queued) | 1.822 us |
| `runtimeGateAcquire` (exclusive immediate) | 1.679 us | `runtimeGateAcquire` (exclusive queued) | 1.850 us |
| `runtimeGateRelease` (use reader batch) | 2.199 us | `runtimeGateRelease` (use writer) | 2.020 us |
| `runtimeGateRelease` (exclusive reader batch) | 2.125 us | `runtimeGateRelease` (exclusive writer) | 2.046 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `RuntimeUseGate.use` (immediate, awaited) | 0.113 us | 4.063 us | 35.9x |
| `RuntimeUseGate.exclusive` (immediate, awaited) | 0.098 us | 4.119 us | 42.2x |

Acquire precedence (immediate use/exclusive, queue fence, epoch increment),
pending-writer accounting, release transitions, FIFO writer and contiguous
reader-batch drain order, strict kind/state/queue validation and ordered
admitted-waiter plans now run in `runtime_gate.blood`. TypeScript retains the
Promise waiter resolvers, async operation invocation, try/finally release
orchestration and Waiter callback queue. Reused instead of duplicating:
`abi.blood` `read_json`/`write_text` helpers and
`conversation_admissions.blood` ordered JSON-object helpers (`ca_input_object`,
`ca_opt_field`, `ca_field_*`, `ca_member`, `ca_num_json`, `ca_bool_json`). The
module adds no top-level wasm initialization. A wrapper `use` or `exclusive`
crosses wasm twice (acquire and release), so the fixed JSON/wasm crossings
account for the ~4 us awaited wrapper cost, negligible against the container
and network I/O the gate guards. Removing the two original non-null assertions
also tightened `scripts/baselines/lint-ratchet.json` (2 stale identities
removed; no baseline raised).

Verification for this wave: `bun run build:blood` produced 15,870,086 bytes
(sha256 `c47b08181c095e527e4dbf65d6a802d75cceb5c03587c1b227a8d7fae5f89ddd`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,243 tests (3 new); targeted `bun test
tests/runtime-gate.test.ts tests/runtime-access.test.ts` passed 14 tests / 2
files; `bun test tests` passed 1,412 tests / 187 files; `bun run typecheck`,
`bun run check:quality`, `bun run check:config` and `bun run build:ui && bun run
check:client-bundle` exited 0; `bun run test:workers` was left to parent
integration.

### Wave added on 2026-12-25 (conversation workspace-revision decisions)

A 63-scenario differential run compared the archived `git archive HEAD`
`src/conversation/workspace-revision.ts` (imports rewritten to this checkout's
modules) with the Blood-backed wrapper in the same Bun process using mocked
store/admission seams, `reviewHead`/`credential` callbacks, deterministic
UUID/clock values and mocked remote-head fetches. Response status, headers,
exact body text, admission arguments, call order and thrown error names/codes
matched exactly (0 diffs) across 41 submit cases (valid and invalid revisions
including 64-char IDs, null/string remote heads and extra/missing fields; key
truthiness, empty/missing/non-string keys, replaceQueue and delivery variants;
absent/empty/string/number/array/object users; quoted/escaped/Unicode text;
missing/empty/null/number session IDs) and 22 verification cases (session and
binding precedence, pending/missing/invalid stored receipts, null/undefined and
mismatched review heads/trees, changed/unchanged/null remote heads with and
without a token, 404 and thrown fetch, thrown credential and thrown reviewHead).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `workspaceRevisionSubmitPlan` (proceed) | 8.070 us | `workspaceRevisionSubmitPlan` (invalid key) | 2.803 us |
| `workspaceRevisionSubmitPlan` (invalid revision) | 1.973 us | `workspaceRevisionSessionPlan` (continue) | 0.801 us |
| `workspaceRevisionSessionPlan` (reply) | 0.818 us | `workspaceRevisionReceiptPlan` (conflict) | 1.017 us |
| `workspaceRevisionReceiptPlan` (accepted) | 0.986 us | `workspaceRevisionReceiptPlan` (refused) | 0.831 us |
| `workspaceRevisionBindingGate` (continue) | 5.065 us | `workspaceRevisionBindingGate` (block) | 4.388 us |
| `workspaceRevisionCheckoutGate` (continue) | 3.286 us | `workspaceRevisionCheckoutGate` (unverified) | 2.466 us |
| `workspaceRevisionRemoteGate` (continue) | 2.732 us | `workspaceRevisionRemoteGate` (changed) | 2.664 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `submitWorkspaceRevision` (accepted, mocked seams) | 54.463 us | 64.076 us | 1.18x |
| `verifyWorkspaceRevision` (valid, mocked seams) | 11.257 us | 25.519 us | 2.27x |

Conversation revision key/delivery eligibility, reviewed-revision validation,
prompt and digest-text composition, session-availability gating, admission
receipt precedence (key conflict vs accepted vs refused vs queue refusal) and
binding/checkout/remote verification gates with exact strings, status codes and
field order now run in `workspace_revision.blood`. TypeScript retains store and
admission reads/writes, `turnDigest` SHA-256, `newTurn` UUID/clock inputs,
`Response` construction, error classes/throw mapping, remote credential/network
I/O and async orchestration. Reused instead of duplicating:
`workspace_revision.blood`'s selection parser and `workspace_patch.blood`
revision rules through it, `workspace_repository.blood`'s receipt parser at
the wrapper boundary, `conversation_admissions.blood` ordered JSON and strict
equality helpers, `control_plane.blood` JS string coercion (and
`slack_forms.blood` number formatting through it) and `abi.blood` JSON/text
helpers. The module adds no top-level wasm initialization.

Verification for this wave: `bun run build:blood` produced 16,157,971 bytes
(sha256 `47ce87a6f5f661a6a8f1313d8e796f5f0c9aa6208f6dc9c4a3a84cd50422d595`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,260 tests (6 new); targeted `bunx vitest run
test/workspace-revision.test.ts` passed 9 tests / 1 file; `bun test tests`
passed 1,412 tests / 187 files; `bun run typecheck`, `bun run check:quality`,
`bun run check:config` and `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Wave added on 2026-12-25 (harness-feedback intake decisions)

A 158-scenario differential run compared the archived `git archive HEAD`
`src/conversation/harness-feedback-intake.ts` (imports rewritten to this
checkout's modules) with the Blood-backed wrapper in the same Bun process using
identical mocked Durable Object storage/transactions, fixed clocks, and mocked
GitHub responses. Response status, headers, exact body text, storage get/put/
delete order and arguments, snapshots and fetch calls matched exactly (0 diffs)
across availability and method precedence, invalid/valid report bodies
(including CRLF/title/description normalization, Unicode and limit edges),
thirteen prior-state variants (filed with/missing/null issue, filing, truthy
non-objects and JS-falsy values), quota day mismatch/reset/midnight/next-day/
leap-day and count 0–11, fractional, negative, string, boolean, array and object
threshold edges, created/rejected/unknown GitHub statuses (including malformed
201 bodies, URL mismatch, labeled/unlabeled and thrown fetch), and four
multi-step create/replay/reject/unknown and daily-limit/next-day flows. Two
additional malformed stored-quota cases (matching day, missing count) were
excluded: the original persisted `NaN` while the JSON ABI carries `null`; this
module never writes that state.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `harnessFeedbackIntakeAvailabilityGate` (valid) | 1.012 us | `harnessFeedbackIntakeAvailabilityGate` (invalid) | 2.256 us |
| `harnessFeedbackIntakeMethodGate` (POST) | 0.822 us | `harnessFeedbackIntakeMethodGate` (reject) | 1.676 us |
| `harnessFeedbackIntakeStorageKey` | 1.182 us | `harnessFeedbackIntakePriorClaim` (continue) | 0.987 us |
| `harnessFeedbackIntakePriorClaim` (filed) | 4.942 us | `harnessFeedbackIntakePriorClaim` (unconfirmed) | 2.852 us |
| `harnessFeedbackIntakeQuotaClaim` (new) | 3.338 us | `harnessFeedbackIntakeQuotaClaim` (daily-limit) | 3.086 us |
| `harnessFeedbackIntakeWritePlan` (store) | 6.179 us | `harnessFeedbackIntakeWritePlan` (delete) | 3.073 us |
| `harnessFeedbackIntakeWritePlan` (reply) | 3.068 us | | |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `receiveHarnessFeedback` (created, mocked seams) | 56.525 us | 75.453 us | 1.33x |
| `receiveHarnessFeedback` (filed replay, mocked seams) | 36.121 us | 48.480 us | 1.34x |
| `receiveHarnessFeedback` (daily limit, mocked seams) | 34.508 us | 47.187 us | 1.37x |

Harness-feedback availability/method/invalid-report gates, storage key
composition, prior-state replay/unconfirmed precedence, UTC-day quota selection
with exact threshold and ordered quota+filing put, daily-limit/declined response
plans and created/rejected/unknown write-outcome plans now run in
`harness_feedback_intake.blood`. TypeScript retains env/config reads, bounded
body reading, WebCrypto SHA-256 fingerprinting, the clock and `Date.toISOString`
day serialization, Durable Object storage transactions/reads/writes, GitHub
issue I/O, `Response` construction and async orchestration. Reused instead of
duplicating: `conversation_admissions.blood` JSON/ordered-object helpers,
`control_plane.blood` JS string coercion/number values, `slack_forms.blood` JS
number parsing/formatting and `abi.blood` JSON helpers. The module adds no
top-level wasm initialization. The wrapper cost is dominated by the existing
fingerprint digest and Durable Object transaction; the additional fixed wasm
crossings are ~12–19 us in the mocked wrapper benchmark and negligible against
GitHub network I/O.

Verification for this wave: `bun run build:blood` produced 16,246,495 bytes
(sha256 `4c6053af0abf58569049c13cb14d9e08b437a0331c74022b94daeb2f58f2917d`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,274 tests (5 new); targeted `bunx vitest run
test/harness-feedback.test.ts` passed 6 tests / 1 file; `bun test tests`
passed 1,418 tests / 188 files; `bun run typecheck`, `bun run check:quality`,
`bun run check:config` and `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Startup and footprint

- `blood/backend/aboiteau_backend.wasm`: 19,673,827 bytes raw, 5,265,618 bytes gzip (`gzip -n -c`).
- SHA-256: `233aa654496b05713663366d8f101f611ee6fc99726444f16afb8e8238ca8070`.
- Fresh Bun process import and instantiation of `src/blood/backend.ts`:
  165.2 ms median over seven runs (164.1–198.2 ms).
  This measures the module import inside Bun, excluding process launch.
- Workers and the Vite worker test pool import the wasm as a precompiled
  `WebAssembly.Module`; Bun and the browser bundle fetch the bytes. Browser pages
  that execute a ported module fetch the wasm asset from `/assets/`.

What this means in absolute terms: the scalar decisions are sub-microsecond;
JSON-array helpers are the measurable cost, linear in message count. At a 2 s
poll cadence, a 40-message conversation spends about 0.05 ms per poll on the
batched Blood observation (well under 0.01% of one core), and a 500-message
conversation about 0.75 ms per poll. The remaining gap to TypeScript is the
cost of scanning JSON inside Blood on every call.

### Wave added on 2026-12-25 (lease-renewal step plan decisions)

A 635-scenario differential run compared the archived `git archive HEAD`
`src/conversation/lease-renewal.ts` with the Blood-backed wrapper in the same
Bun process through mocked `LeaseRenewalPorts` and a property-access Proxy.
The matrix covered status results (undefined, null, false, true, 0, empty
string, object), reasons (undefined/null, adopt, renew, empty, wrong case),
native enabled/disabled, container running true/false/undefined, optional
`beforeRenew` as function/undefined/null, and throwing port operations. Port
property reads, `status`/`nativeEnabled`/effect method order, return values and
error messages matched exactly (0 diffs).

Direct Blood plan calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm |
| --- | ---: |
| `conversationLeaseRenewalPlan` (present, maintain) | 1.343 us |
| `conversationLeaseRenewalPlan` (present, release) | 0.816 us |
| `conversationLeaseRenewalPlan` (absent, idle) | 0.715 us |
| `conversationLeaseRenewalPlan` (adopt) | 1.566 us |

Same-process wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `renewConversationLease` (present maintain, close hook) | 0.143 us | 2.882 us | 20.2x |

One-step renewal branch selection (absent adoption gate, present stopped
release, maintain ordering) and lazy port-query descriptors now run in
`lease_renewal.blood`. TypeScript retains the `status()` read, `nativeEnabled()`
call, container-running read, optional close-hook and effect execution, promise
sequencing and orchestration. Reused instead of duplicating: `abi.blood`
`read_json`/`write_text`/JSON helpers, and the existing `conversation_lease.blood`
durable intent transitions and `lease_state.blood` record validation (presence
alone selects this wrapper's path). No top-level wasm initialization was added.
The wrapper uses a small step dispatcher and reduce chain to keep lint-ratchet
complexity and await-in-loop identities at zero new debt.

Verification for this wave: `bun run build:blood` produced 16,089,399 bytes
(sha256 `a99c45ead81bef02d3870af6fd8ce32f56fb305c49a487227c11ec17a480dd3b`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,257 tests (3 new); targeted `bun test
tests/lease-renewal.test.ts` passed 4 tests; `bun test tests` passed 1,412
tests / 187 files; `bun run typecheck`, `bun run check:quality` (tenancy 477
files / 18 allowlisted / 0 violations; lint ratchet 741 existing identities, no
new debt; strict types 165 existing diagnostics, no new debt; DRY 43/355 at 40
and 29/262 at 50; telemetry; file size 4 existing no growth) and `bun run
check:config` exited 0; `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Wave added on 2026-12-25 (project setup profile and dependency graph decisions)

A differential run compared the archived `git archive HEAD`
`src/workspace-project-setup.ts` with the Blood-backed wrapper in the same Bun
process. The first matrix covered profile shapes (repository URLs, registry
forms, OID/digest/checker/cache edges, undefined and non-finite properties),
text byte/BOM/surrogate edges, JSONC comments/trailing commas/duplicate keys
and fixture platform variants. A second 706-case matrix covered manifest and
lockfile containers, forbidden keys, dependency maps and specs, trusted
dependency sorting/mismatch, package tuples/versions/tarballs/integrity,
metadata/bin/optionalPeers/install-script validation, platform compatibility
and optional-branch pruning, graph edges/cycles, and 500 randomized profile
mutations; result status, error name/message, result key order and package
lists matched exactly (0 diffs).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `parseWorkspaceProjectSetupProfile` (valid) | 9.275 us | `parseWorkspaceProjectSetupProfile` (invalid) | 4.504 us |
| `workspaceProjectSetupInputs` (valid) | 34.567 us | `workspaceProjectSetupInputs` (invalid digest) | 14.529 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `parseWorkspaceProjectSetupProfile` (valid) | 0.630 us | 9.179 us | 14.57x |
| `workspaceProjectSetupInputs` (valid) | 17.166 us | 53.670 us | 3.13x |
| `workspaceProjectSetupInputsForRegistry` (valid) | 13.379 us | 40.592 us | 3.03x |

Profile validation/projection, manifest/lockfile byte and digest gates,
dependency/package metadata validation, compatibility filtering, reachability
and package ordering now run in `workspace_project_setup.blood`.
`workspace_project_setup_report.blood` exposes its existing profile parser,
canonical projection and registry validator as public wrappers instead of
duplicating those rules. TypeScript retains `Bun.JSONC.parse` decoding,
`TextEncoder`/`TextDecoder` round-trip preparation, SHA-256 hashing, thrown
error mapping and orchestration. Package ordering matches JavaScript
`localeCompare` for the restricted package-name/exact-version character set
(ICU root/en-US collation, verified across 20,000 random string pairs).

Verification for this wave: `bun run build:blood` produced 16,407,805 bytes
(sha256 `e6ac6ec466ff2c0d2ab893496e54176a4feabef29e2fc3c83eeef170d6651ebf`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,289 tests (7 new in
`workspace_project_setup_tests.blood`); targeted `bun test` for
`workspace-project-setup-profile`, `workspace-project-setup-work`,
`workspace-project-setup-host`, `workspace-project-setup-guest` and
`qualify-ratchet-setup` passed 21 tests / 5 files; `bun test tests` passed
1,418 tests / 188 files; `bun run typecheck`, `bun run check:quality`
(tenancy 489 files / 18 allowlisted / 0 violations; lint ratchet 741 existing
identities, no new debt; strict types 165 existing diagnostics, no new debt;
DRY 43/355 at 40 and 29/262 at 50; telemetry; file size 4 existing no growth)
and `bun run check:config` exited 0; `bun run build:ui && bun run
check:client-bundle` exited 0; `bun run test:workers` was left to parent
integration.

### Wave added on 2026-12-25 (GitHub review-source validation and projection decisions)

A 3,553-scenario differential run compared the archived `git archive HEAD`
`src/github-review-source.ts` with the Blood-backed wrapper in the same Bun
process using mocked fetchers and fresh `Response` bodies. Request URL, method,
redirect, accept/API-version/user-agent/authorization headers, AbortSignal
presence, fetch call counts and outcome (JSON-stringified result property order
or `GitHubReviewSourceError` name/message) matched exactly (0 diffs) across
repository identity inputs and response schemas, snapshot input and payload
matrices (extra fields, case-preserved names, Unicode Kelvin lowercase,
codepoint vs UTF-16 length boundaries, labels/reviewers/teams ordering and
duplicates), diff inputs (40/64-char SHAs and RegExp.test coercion), all file
statuses, hunk header/patch edge cases (CRLF, missing newline markers, partial
hunks, trailing newlines, multiple hunks), numeric safe-integer boundaries, the
300-file cap, 128 KiB JSON.stringify byte cap including near-boundary padding,
redirect/location/status/oversized-body/network failures and malformed wrapper
shapes. Lone UTF-16 surrogates in response strings were excluded from the exact
matrix: the shared UTF-8 wasm ABI normalizes them to U+FFFD, as in other Blood
modules.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `githubReviewSourceConstants` | 2.731 us | `githubReviewSourceValidRepository` | 0.503 us |
| `githubReviewSourceValidRepository` (invalid) | 0.429 us | `githubReviewSourceValidSnapshotInput` | 0.942 us |
| `githubReviewSourceRequestPlan` (repository) | 3.618 us | `githubReviewSourceRequestPlan` (snapshot) | 3.924 us |
| `githubReviewSourceRequestPlan` (diff) | 4.553 us | `githubReviewSourceResponseGate` | 0.512 us |
| `githubReviewSourceHunkRange` | 1.069 us | `githubReviewSourceValidatePatch` | 1.400 us |
| `githubReviewSourceParseRepository` | 2.152 us | `githubReviewSourceParseSnapshot` | 11.579 us |
| `githubReviewSourceParseComparison` | 13.799 us | `githubReviewSourceParseComparison` (invalid) | 7.066 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds,
mocked fetcher returning a fresh 200 JSON `Response`):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `readGitHubReviewRepository` (valid, mocked fetch) | 36.702 us | 45.657 us | 1.24x |
| `readGitHubReviewSnapshot` (valid, mocked fetch) | 42.181 us | 58.311 us | 1.38x |
| `readGitHubReviewDiff` (valid, mocked fetch) | 42.423 us | 58.779 us | 1.39x |
| `readGitHubReviewRepository` (invalid before fetch) | 0.645 us | 2.061 us | 3.19x |

Canonical owner/repository name validation, SHA and positive/nonnegative
safe-integer checks, snapshot/repository/comparison schema and identity
validation, hunk header parsing, patch hunk completeness/count validation, JS
`JSON.stringify` byte-size accounting, request URL/header plans, response gate
and ordered result projections now run in `github_review_source.blood`.
TypeScript retains HTTP fetches, `Headers`/`AbortSignal` construction, bounded
JSON response reading, `GitHubReviewSourceError` construction/throw mapping and
async orchestration. Reused instead of duplicating: `abi.blood` JSON/UTF
helpers, `conversation_admissions.blood` ordered JSON helpers,
`workspace_repository.blood`'s 40/64 lowercase hex commit predicate,
`slack_forms.blood`'s JS number formatting and
`provider_catalog_cache.blood`'s canonical JSON integer numbers. The module
adds no top-level wasm initialization. `src/github-review-source.ts` reuses the
API JSON interfaces to keep the DRY baseline unchanged.

Verification for this wave: `bun run build:blood` produced 16,688,476 bytes
(sha256 `70d134661dbeba4bc390819616ae4397a763ffc5874541849645391db1a03c10`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,317 tests (7 new in
`github_review_source_tests.blood`); targeted `bun test
tests/github-review-source.test.ts tests/github-workflow-runs.test.ts` passed
19 tests / 2 files; `bun test tests` passed 1,426 tests / 189 files;
`bun run typecheck`, `bun run check:quality` (tenancy 497 files / 18 allowlisted
/ 0 violations; lint ratchet 741 existing identities, no new debt; strict types
165 existing diagnostics, no new debt; DRY 43/355 at 40 and 29/262 at 50;
telemetry; file size 4 existing no growth) and `bun run check:config` exited 0;
`bun run build:ui && bun run check:client-bundle` exited 0; `bun run
test:workers` was left to parent integration.

### Wave added on 2026-12-25 (GitHub review webhook ingress decisions)

A 2,542-check differential run compared the archived `git archive HEAD`
`src/github-review-webhook.ts` with the Blood-backed wrapper in the same Bun
process using fresh requests and mocked `forward` seams. Path construction and
secret derivation (valid/invalid keys, UUID versions/variants/case/sentinels,
master UTF-8 byte boundaries including multi-byte text, error class name/message
and exact secret message bytes), route/header/method/master/content-type/
signature precedence, signature byte tampering and body-size boundaries,
event/delivery normalization across event names, delivery IDs, payload action/
repository/reviewer/SHA/state/label variants, raw JSON decode/UTF-8/BOM/
duplicate-key/lone-surrogate-escape/huge-exponent cases, forward status/throw
mapping, forwarded call counts, response bodies and JSON-stringified forwarded
delivery property order matched exactly (0 diffs).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `githubReviewWebhookConstants` | 0.776 us | `githubReviewWebhookPath` (valid) | 2.327 us |
| `githubReviewWebhookPath` (invalid) | 1.076 us | `githubReviewWebhookSecretPlan` (valid) | 1.751 us |
| `githubReviewWebhookSecretPlan` (invalid) | 1.278 us | `githubReviewWebhookRoute` (valid) | 2.888 us |
| `githubReviewWebhookRoute` (invalid) | 0.736 us | `githubReviewWebhookSignatureValid` (valid) | 0.755 us |
| `githubReviewWebhookSignatureValid` (invalid) | 0.572 us | `githubReviewWebhookContentTypeValid` (valid) | 0.746 us |
| `githubReviewWebhookContentTypeValid` (invalid) | 0.617 us | `githubReviewWebhookRequestPlan` (ok) | 4.053 us |
| `githubReviewWebhookRequestPlan` (405) | 1.642 us | `githubReviewWebhookDeliveryPlan` (delivery) | 16.041 us |
| `githubReviewWebhookDeliveryPlan` (204) | 1.897 us | `githubReviewWebhookForwardStatus` | 0.616 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7
rounds, mocked `forward` returning a fresh 202 `Response`):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `githubReviewWebhookPath` (valid) | 0.225 us | 2.357 us | 10.46x |
| `githubReviewWebhookPath` (invalid) | 0.244 us | 1.434 us | 5.87x |
| `deriveGitHubReviewWebhookSecret` (valid, HMAC) | 13.876 us | 16.549 us | 1.19x |
| `deriveGitHubReviewWebhookSecret` (invalid) | 0.544 us | 2.077 us | 3.82x |
| `handleGitHubReviewWebhook` (signed ping 204) | 68.416 us | 81.199 us | 1.19x |
| `handleGitHubReviewWebhook` (forward 202) | 83.285 us | 108.638 us | 1.30x |
| `handleGitHubReviewWebhook` (auth 401) | 2.906 us | 5.299 us | 1.82x |

Webhook path validation/encoding, secret-plan validation and NUL-delimited
message composition, canonical route identity decoding, header signature/
content-type gates, request-gate precedence, delivery normalization/event
projection and forward status mapping now run in `github_review_webhook.blood`.
TypeScript retains Request/Response, bounded body reading, TextDecoder/JSON.parse,
WebCrypto HMAC derivation and signature verification, TypeError mapping and async
orchestration. Reused instead of duplicating: `abi.blood` JSON/UTF-16/JS-trim
helpers, `conversation_admissions.blood` ordered-object helpers,
`conversation_key.blood` `safe_decode_text`, `work_turn_link.blood`
`is_conversation_key`, `publication_contract.blood` `is_publication_uuid`
(ASCII-lowercased for the case-insensitive pattern), `workspace_profile.blood`
`encode_uri_component` and `github_review_trigger.blood` `parse_review_event`.

Verification for this wave: `bun run build:blood` produced 17,220,447 bytes
(sha256 `838f4461e65536471d687be933ba8a33b864421669fc0f6fb74755d3e3c62526`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,349 tests (5 new in
`github_review_webhook_tests.blood`); targeted `bun test` for the six GitHub
review/webhook suites passed 48 tests / 6 files; `bun test tests` passed 1,426
tests / 189 files; `bun run typecheck`, `bun run check:quality` (tenancy 505
files / 17 allowlisted legacy sites / 0 violations; lint ratchet 741 existing
identities, no new debt; strict types 165 existing diagnostics, no new debt; DRY
43/355 at 40 and 29/262 at 50; telemetry; file size 4 existing no growth) and
`bun run check:config` exited 0; `bun run build:ui && bun run
check:client-bundle` exited 0; `bun run test:workers` was left to parent
integration.

### Wave added on 2026-12-25 (alert source-aggregation decisions)

A 40-scenario differential run compared the archived `git archive HEAD`
`src/alert-aggregation.ts` (imports rewritten to this checkout's modules) with
the Blood-backed wrapper in the same Bun process using mocked Settings handles,
list/agent seams and fixed JSON payloads. Returned AlertSources metrics/spend/
budget totals, source/failure/residual arrays, error names/messages from
`AlertSourceLimitError`, concurrency peaks, constants and rejection outcomes
matched exactly (0 diffs) across strict sums/duplicates/rejected rows,
missing/null/primitive payloads, negative/non-number metrics and amounts, error
precedence, null payload property-access TypeErrors, non-OK/invalid-JSON/fetch
failures, list failures, 100/101-agent cap boundary, concurrency 0/negative/
fractional/2 clamping, legacy defaults/raw negatives/invalid-JSON catches/non-OK
parses/property-access throws and class message counts. The differential found
one exactness issue, fixed before the final run: Blood-requested payload
property-access throw targets had to evaluate the original expressions
(`metrics.metrics`, `usage.costUSD`, `settings.dailyBudgetUSD`,
`metricsBody.metrics`, etc.) to preserve the engine TypeError message.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `alertSourceValues` (valid) | 4.506 us | `alertSourceValues` (invalid) | 2.282 us |
| `alertSourceAggregate` (2 reads) | 10.100 us | `alertSourceLimit` (101) | 0.894 us |
| `alertSourceConcurrency` (2.9) | 0.730 us | `alertSourceLegacySources` (global) | 6.031 us |

Source caps, concurrency clamping, fan-out limit/response error texts, metrics
and amount validation with precedence, legacy projection/fallback, strict read
aggregation/order/residual and all nullish/error decisions now run in
`alert_aggregation.blood`. TypeScript retains Settings DO fetch/json I/O,
catch fallbacks, bounded async fan-out scheduling, tenancy enumeration,
`AlertSourceLimitError`/Error construction and throw mapping, and orchestration.
Reused instead of duplicating: `alerts.blood` `format_number`, `abi.blood`
JSON/UTF helpers and `conversation_admissions.blood` ordered-object helpers.
The module adds no top-level wasm initialization.

Verification for this wave: `bun run build:blood` produced 17,267,229 bytes
(sha256 `1f755947492aa71cc52500297bedea7b9fcd7718bfbe1aadf21ff06e2ca1821c`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,357 tests (8 new in
`alert_aggregation_tests.blood`); targeted `bun test
tests/alerts.test.ts tests/blood-backend.test.ts` passed 16 tests / 2 files;
targeted worker suites `test/alert-aggregation.test.ts` and
`test/scheduled-alerts.test.ts` passed 18 tests / 2 files; `bun test tests`
passed 1,426 tests / 189 files; `bun run typecheck`, `bun run check:quality`
(tenancy 507 files / 17 allowlisted legacy sites / 0 violations; lint ratchet
741 existing identities, no new debt; strict types 165 existing diagnostics, no
new debt; DRY 43/355 at 40 tokens and 29/262 at 50 tokens; telemetry; file size
4 existing no growth) and `bun run check:config` exited 0; `bun run build:ui &&
bun run check:client-bundle` exited 0 (`7 assets`); `bun run test:workers` was
left to parent integration.

### Wave added on 2026-12-25 (GitHub review preview decisions)

A 77-scenario differential run compared the archived `git archive HEAD`
`src/github-review-preview.ts` (imports rewritten to this checkout's modules)
with the Blood-backed wrapper in the same Bun process using mocked binding and
token callbacks, global fetch snapshot fixtures, and fresh request bodies.
Status, response text, allow/cache-control/content-type headers, call order
(binding/token/fetch), thrown error names/messages, method-gate/body-size/UTF-8/
JSON edge cases, strict-schema field/reviewer/pull/branch/label limits
(including Unicode code point and trim boundaries), binding/repository URL
normalization (query, fragment, backslash, dot and percent-encoded dot
segments), repository-change precedence, reviewer-request selection, trigger
match reasons/missing-label order and 503/409/405/400/200 replies matched
exactly (0 diffs). The differential found two exactness issues, both fixed
before the final run: Zod v4 string min/max checks count Unicode code points
rather than UTF-16 code units for base-branch and label bounds, and missing or
null binding IDs compare equal on both binding reads rather than refusing the
result plan. JS falsy bindings map to the missing-binding 409 before repository
validation.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `githubReviewPreviewConstants` | 2.510 us | `githubReviewPreviewMethodGate` (proceed) | 0.743 us |
| `githubReviewPreviewMethodGate` (405) | 1.856 us | `githubReviewPreviewInputPlan` (valid) | 4.225 us |
| `githubReviewPreviewInputPlan` (invalid) | 2.349 us | `githubReviewPreviewBindingPlan` (valid) | 2.090 us |
| `githubReviewPreviewBindingPlan` (missing) | 2.260 us | `githubReviewPreviewResultPlan` (matched) | 6.637 us |
| `githubReviewPreviewResultPlan` (missing labels) | 6.365 us | `githubReviewPreviewSourceErrorReply` | 1.609 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7
rounds, mocked fetch returning a fresh 200 JSON snapshot):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `githubReviewPreview` (405) | 0.779 us | 2.943 us | 3.78x |
| `githubReviewPreview` (400) | 6.495 us | 10.426 us | 1.61x |
| `githubReviewPreview` (409) | 7.791 us | 14.862 us | 1.91x |
| `githubReviewPreview` (200) | 87.234 us | 96.286 us | 1.10x |

Method/input/binding/repository/identity validation, strict-schema normalization
with trimmed labels, binding truthiness and URL pathname/dot-segment extraction,
reviewer-request selection, trigger match/reason projection, binding-change
precedence, response body field order and exact reply/error plans now run in
`github_review_preview.blood`. TypeScript retains bounded body reading,
UTF-8 decoding/JSON.parse, binding/token callbacks, snapshot GitHub network I/O,
Response construction and async orchestration. Reused instead of duplicating:
`abi.blood` JSON/UTF/JS-trim/truthiness helpers, `conversation_admissions.blood`
ordered-object helpers, `agent_policy.blood` Cc control detection,
`agent_tools.blood` `new URL(url).pathname.slice(1)` extraction,
`github_review_report.blood` reviewer-request selection and
`github_review_trigger.blood` `match_review_state`. The module adds no top-level
wasm initialization.

Verification for this wave: `bun run build:blood` produced 17,516,496 bytes
(sha256 `944bb4c9eda8f2af6fa8e1d586548d3e90ad173b998779725b7b4e607d27a5c6`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,392 tests (5 new in
`github_review_preview_tests.blood`); targeted `bun test` for the eight GitHub
review/automation suites passed 70 tests / 8 files; targeted worker suite
`bunx vitest run test/github-review-preview.test.ts` passed 3 tests;
`bun test tests` passed 1,426 tests / 189 files; `bun run typecheck`,
`bun run check:quality` (tenancy 515 files / 17 allowlisted legacy sites / 0
violations; lint ratchet 1,322 files / 741 existing identities, no new debt;
strict types 165 existing diagnostics, no new debt; DRY 43/355 at 40 tokens and
29/262 at 50 tokens; telemetry; file size 4 existing no growth) and
`bun run check:config` exited 0; `bun run build:ui && bun run
check:client-bundle` exited 0 (`7 assets`); `bun run test:workers` was left to
parent integration.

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

### Wave added on 2026-12-25 (session-host decisions)

A 65-check differential run (63 `sessionOperations` scenarios plus 2
`repositoryImportPreparation` invocation paths) compared the archived
`git archive HEAD` `src/conversation/session-host.ts` (imports rewritten to
this checkout's modules) with the Blood-backed wrapper in the same Bun process
using mocked native/embedded harnesses, `checkInternet`, metadata/prompt/config
and server-info seams with ordered effect logs. Returned host keys and method
identities, required effect order (including duplicate internet checks around
repository preparation and policy verification), prompt payload key order,
delivery, message id, default-source versus explicit source values, metadata
call order, error propagation, receipt mismatch text, unreadable-receipt
`TypeError` name/message and repository-preparation outcomes matched exactly
(0 diffs) across native/embedded wiring, explicit/omitted/undefined/null/typed
sources, unicode/empty/missing/non-string operation ids, policy verification
accept/bad-version/bad-policy/server-info-failure paths, repository getter
presence/throw timing, check/harness/prompt/metadata/submit failures, receipt
session/operation/both mismatches, missing/extra/primitive/null/undefined
receipts and both preparation paths.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `sessionHostPlan` (native) | 0.895 us | `sessionHostPlan` (embedded) | 1.172 us |
| `sessionHostNativeSubmit` (default source) | 0.863 us | `sessionHostNativeSubmit` (slack) | 0.925 us |
| `sessionHostReceipt` (match) | 1.285 us | `sessionHostReceipt` (mismatch) | 1.320 us |
| `sessionHostReceipt` (type_error) | 0.833 us | | |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| two host setups | 0.163 us | 2.338 us | 14.3x |
| native submit (mocked) | 0.181 us | 1.257 us | 6.95x |
| embedded submit (mocked) | 0.157 us | 1.539 us | 9.77x |
| embedded prepare (valid policy) | 5.240 us | 6.495 us | 1.24x |
| embedded use (mocked) | 0.187 us | 0.175 us | 0.94x |

Embedded/native host selection, availability and wiring descriptors, ordered
prepare/use/submit effect plans (including the lazy optional repository
preparation step), native prompt delivery/message-id/default-source/field-order
projection and receipt session/operation strict-match acknowledgement with the
exact mismatch error now run in `session_host.blood`. TypeScript retains the
OpenCode harness/client calls, accounting-policy verification, repository-import
closure delegation, error classes/throw mapping (including realizing the native
`TypeError` for a null/undefined receipt) and async orchestration. Reused
instead of duplicating: `conversation_admissions.blood` JSON/option and
strict-equality helpers (`ca_opt_field`, `ca_strict_option_eq`) and
`control_plane.blood` `ctrlp_js_string` for template-literal message-id
coercion. The module adds no top-level wasm initialization.

Verification for this wave: `bun run build:blood` produced 15,878,960 bytes
(sha256 `2cedeb9b07cddf2e8a43b0ec50aeb4e4a111b83f7537c6526c4b382f365ce82b`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,243 tests (3 new); targeted
`bunx vitest run test/workspace-repository.test.ts
test/session-recovery.test.ts test/session-unreplayable.test.ts
test/native-check-grants.test.ts tests/session-owner.test.ts` passed 35 tests /
4 files; `bun test tests` passed 1,412 tests / 187 files; `bun run typecheck`,
`bun run check:quality`, `bun run check:config` and `bun run
build:ui && bun run check:client-bundle` exited 0; `bun run test:workers` was
left to parent integration.

### Wave added on 2026-12-25 (OpenCode device credential policy)

A 67-scenario differential run compared the archived `git archive HEAD`
`src/conversation/opencode-device.ts` with the Blood-backed wrapper in the same
Bun process under mocked store/post seams and a fixed `Date.now`: 43 renewal
timelines (unchanged/eligibility boundaries, credential selection/shadowing,
unrecognized account, request success, response failure, token validation and
organization-change precedence) and 24 `isDeviceCredential` inputs matched
exactly (0 diffs), including request URL/headers/body, response reading bounds,
store save/load state, credential field order, error messages and the original
`&&` falsy results (`""`, `null`, `undefined`, `0`, `false`).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `opencodeDeviceCredentialResult` (valid) | 3.678 us | `opencodeDeviceIsCredential` (flag, valid) | 3.390 us |
| `opencodeDeviceRenewPlan` (renew) | 7.786 us | `opencodeDeviceResponseGate` (ok) | 0.623 us |
| `opencodeDeviceToken` (valid) | 1.578 us | `opencodeDeviceApply` (matching org) | 7.375 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `isDeviceCredential` (valid) | 0.015 us | 3.728 us | 249x |
| `renewDevice` unchanged path (awaited) | 0.142 us | 6.360 us | 44.8x |
| `renewDevice` refresh success path (awaited) | 6.510 us | 27.011 us | 4.15x |

Device credential recognition, renewal eligibility and request/body plans,
response-ok and token validation gates, organization-change equality, expiry
computation and merged credential field order now run in
`opencode_device.blood`. TypeScript retains the store reads/writes,
network/serialized-queue I/O, `readBoundedJsonResponse`, `AbortSignal.timeout`,
clocks (`Date.now`), error throwing and async orchestration. Reused instead of
duplicating: `agent_providers.blood` `AP_CONSOLE_SERVER`/`ap_str_eq_field`,
`conversation_admissions.blood` ordered-object/strict-equality/undefined
helpers, `provider_catalog_cache.blood` integer-or-float number formatting,
`slack_forms.blood` `js_number` and `abi.blood` JSON/UTF-8 helpers. The module
adds no top-level wasm initialization.

Verification for this wave: `bun run build:blood` produced 16,152,832 bytes
(sha256 `4e97ef491eab0ca7e539c385b68d8076a00855de901a2819de3457c8d3dabe32`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,259 tests (6 new); targeted `bunx vitest run
test/agent-provider-store.test.ts` passed 3 tests; `bun test tests` passed
1,412 tests / 187 files; `bun run typecheck`, `bun run check:quality`,
`bun run check:config` and `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Wave added on 2026-12-25 (recycle-route decisions)

An 82-scenario differential run compared the archived `git archive HEAD`
`src/conversation/recycle-route.ts` with the Blood-backed wrapper in the same
Bun process using mocked callbacks, lock/usage wrappers and ordered call logs.
Response status, statusText, headers, exact body text, blocked-response identity
and pass-through, callback order, restart call count, synchronous versus
rejected outcomes and error names/messages matched exactly (0 diffs) across
truthy/falsy/non-boolean returns at every gate and effect, blocked response/
falsy/plain-object returns, restart absent/undefined/null/function/throw/promise/
non-function, all failure precedence combinations, callback throws, and wrapper
sync-throw/reject/sync-return paths.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `recycleRoutePlan` (no restart) | 4.733 us | `recycleRoutePlan` (restart) | 5.133 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `recycleRoute` (success, mocked seams) | 0.473 us | 6.165 us | 13.03x |
| `recycleRoute` (success + restart, mocked seams) | 0.458 us | 6.648 us | 14.51x |

The locked/usage-lifecycle step plan, gate and effect ordering, outcome
precedence, failure strings, status codes, JSON body field order (including
`ok` before `error` for 503 refusals and error-only 409 conflicts), success
body and optional sync restart placement now run in `recycle_route.blood`.
TypeScript retains every callback into the Durable Object collaborators
(`withLock`, `withUsageLifecycle`, upgrades, blocked lifecycle, stream drain,
checkpoint capture, container stop, lease release, snapshot clear and restart
abort), `Response` construction and async error propagation. Reused instead of
duplicating: `conversation_admissions.blood` ordered JSON-object helpers
(`ca_empty_object`/`ca_set`) and `abi.blood` JSON decode/write helpers. The
module adds no top-level wasm initialization. A wrapper call crosses wasm once
to fetch the plan and then executes descriptors in order; the fixed JSON/wasm
crossing cost accounts for the ~6 us wrapper time, negligible against the
locked lifecycle, checkpoint and container stop I/O the route gates. Added
`tests/recycle-route.test.ts` (8 wrapper scenarios) and
`blood/backend/recycle_route_tests.blood` (3 Blood regression tests).

Verification for this wave: `bun run build:blood` produced 16,213,799 bytes
(sha256 `6583b256db27e66add697326acbc55ecd61f7da4793c1fbcb8f0c85a4d3bf01a`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,272 tests (3 new); targeted `bunx vitest run
test/recycle-image.test.ts` passed 5 tests / 1 file; `bun test tests` passed
1,426 tests / 189 files; `bun run typecheck`, `bun run check:quality`,
`bun run check:config` and `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Wave added on 2026-12-25 (work-run transfer store decisions)

A 46-scenario differential run (1,019 store calls per implementation,
including a 972-combination relaxed-schema recipient-offer matrix) compared the
archived `git archive HEAD` `src/work-run-transfer-store.ts` with the
Blood-backed wrapper in the same Bun process through an in-memory
`bun:sqlite` D1 shim and fixed `Date.now`. It covered offer row projection
(null/missing/unicode/claimed), insert fresh and replay with null/empty/maximum
ASCII and 2-byte UTF-8 replies, oversize rejection before cleanup, the bounded
100-row expired-payload cleanup, insert-not-retained failure, listClaimed
ordering/ties/limit/ownership, recipient live/expired strict boundary/digest/
owned branches plus relaxed rows, and claim success/failure snapshot, expiry,
recipient digest, verified-account, tenant-owner, agent-tenant, email
normalization, retry and relaxed claimed-at-null cases. Results, thrown error
messages and full `work_run_transfers` table dumps matched exactly (0 diffs).

Direct Blood call timings (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call; 1000 iterations for the 64 KiB reply
gate):

| Operation | Blood via wasm |
| --- | ---: |
| `workRunTransferStoreConstants` | 0.655 us |
| `workRunTransferStoreRow` | 3.305 us |
| `workRunTransferStoreRecipientOffer` (live) | 3.969 us |
| `workRunTransferStoreRecipientOffer` (claimed) | 3.927 us |
| `workRunTransferStoreNormalizeEmail` | 0.757 us |
| `workRunTransferStoreReplyGate` (small) | 0.647 us |
| `workRunTransferStoreReplyGate` (64 KiB) | 46.303 us |
| `workRunTransferStoreClaimedRow` | 3.651 us |

Same-process wrapper comparison against the archived store with a stub D1 seam
(warmed, 2000 iterations, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `offerByRequest` | 0.125 us | 3.450 us | 27.5x |
| `recipientOffer` (live) | 0.176 us | 4.322 us | 24.5x |
| `claim` (owned retry) | 0.235 us | 4.669 us | 19.9x |

Column/limit constants, exact error texts, row projection, reply byte gate,
email normalization, recipient eligibility and claimed-owner checks now run in
`work_run_transfer_store.blood`. TypeScript retains D1 prepare/bind/run/first/
all, the SQL atomic claim snapshot guard and EXISTS joins, cleanup clock
(`Date.now`), Error throwing and orchestration. Reused instead of duplicating:
`turn_replies.blood` `TR_TRANSFER_REPLY_LIMIT`, `alerts.blood`
`format_number`, `abi.blood` JSON/UTF/`trim_js` helpers and
`std.text.ascii_lower_str`. The wrapper reads constants once at module load;
no new top-level wasm initialization was added and `runtime.ts` is unchanged.
Moving the recipient-offer filter from SQL to Blood after the primary-key read
and moving the claim-read owner comparison to Blood was verified against the
archived SQL in the differential run.

Verification for this wave: `bun run build:blood` produced 16,347,053 bytes
(sha256 `912472d852d79feacd4fbdcaf190d70a0fb25b521300b557b582e63ce67b9138`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,287 tests (5 new); targeted `bun test
tests/blood-backend.test.ts` passed 8 tests; targeted `bunx vitest run
test/auth-signup.test.ts` passed 23 tests; `bun test tests` passed 1,418
tests / 188 files; `bun run typecheck`, `bun run check:quality` (tenancy 489
files / 18 allowlisted / 0 violations; lint ratchet 1,295 files / 741 existing
identities, no new debt; strict types 165 existing diagnostics, no new debt; DRY
43/355 at 40 and 29/262 at 50; telemetry; file size 4 existing no growth) and
`bun run check:config` exited 0; `bun run build:ui && bun run
check:client-bundle` exited 0; `bun run test:workers` was left to parent
integration.

### Wave added on 2026-12-25 (workspace team-store decisions)

A 175-scenario differential run compared the archived `git archive HEAD`
`src/workspace-team-store.ts` with the Blood-backed wrapper in the same Bun
process using mocked D1/Tenancy statements, Durable Object storage, Settings
hint/slack stubs, deterministic UUIDs and clocks, and ordered effect logs.
Response status/headers/JSON body field order, storage snapshots, workspace
hints and DB/storage/settings/UUID call order matched with 0 behavioral diffs
across 172 exact scenarios and 3 malformed null/undefined internal-body
scenarios that throw the same TypeError type in the same precedence position
(only Bun/JSC call-site message text differs; both call `Object.keys` /
property access and produce the standard V8 TypeError message). Coverage
included names/actions JS coercion, hint fetch success/failure, route prefix
and tenant/name boundaries, hint-index GET/POST/invalid JSON, authority
owner/member/legacy/bootstrap/stamp mismatch, privileged view projection and
expiry/recipient filtering, commit expiry filtering, invite validation/owner/
member/duplicate/100-limit/expiry boundaries, email Unicode normalization and
regex/length cases, cancel/edit/remove gates and invitation cleanup, token
verification gate order with preview/accept/repeat/hint-write-before-commit and
hint failure, manage access/people/mutation/role/revision precedence,
slack-check and slack browser dispatch, and malformed-payload error order.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `workspaceTeamNames` | 0.972 us | `workspaceTeamAction` | 0.828 us |
| `workspaceTeamDelegates` | 0.756 us | `workspaceTeamInactive` | 1.132 us |
| `workspaceTeamAuthority` | 5.390 us | `workspaceTeamView` (admin) | 11.625 us |
| `workspaceTeamInvite` (proceed) | 13.800 us | `workspaceTeamCancel` (proceed) | 8.361 us |
| `workspaceTeamUpdate` (edit) | 7.078 us | `workspaceTeamManage` (people) | 5.791 us |
| `workspaceTeamRoute` | 2.047 us | `workspaceTeamDirectoryGate` | 1.109 us |
| `workspaceTeamDirectoryDispatch` (slack) | 3.249 us | `workspaceTeamIndex` (new) | 2.789 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `workspaceAction` | 0.009 us | 0.841 us | 94.8x |
| `teamStore` people (mocked seams, body consumed) | 11.650 us | 55.560 us | 4.77x |

Workspace team role/delegation rules, exact request bodies, email
normalization (including JavaScript U+0130 expansion and Greek final-sigma
context) and matching, invitation validation/expiry checks, authority
resolution, view/projection ordering, invite/cancel/edit/remove/commit plans,
invitation-token gate ordering, join/preview/hint plans, management action
routing, Durable Object route/name validation, directory gates/dispatch and
hint-index validation/dedupe now run in `workspace_team_store.blood`.
TypeScript retains D1 statements, Durable Object storage and Settings RPC,
opaque token generation/hash/verification, UUID generation, clocks
(`Date.now`), `Response` construction, malformed-body TypeError boundary
mapping and async orchestration. Reused instead of duplicating:
`tenancy.blood` `valid_tenant_id_text`, `control_plane.blood`
`ctrlp_js_string`, `slack_forms.blood` JS number formatting, `abi.blood`
UTF-16/trim/whitespace/JSON helpers and `conversation_admissions.blood`
ordered JSON/object helpers. The module adds no top-level wasm initialization.

Verification for this wave: `bun run build:blood` produced 16,344,916 bytes
(sha256 `3011af1b06d0cd9a2ffc4006f64f444d1e848f8d549ea18617c931c4a5787cad`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,282 tests (13 new); targeted `bunx vitest run
test/auth-foundation.test.ts test/slack-policy.test.ts` passed 31 tests /
2 files; `bun test tests` passed 1,418 tests / 188 files; `bun run
typecheck`, `bun run check:quality`, `bun run check:config` and `bun run
build:ui && bun run check:client-bundle` exited 0; `bun run test:workers` was
left to parent integration.

### Wave added on 2026-12-25 (work-run transfer route decisions)

A 133-scenario differential run compared the archived `git archive HEAD`
`src/work-run-transfer-route.ts` with the Blood-backed wrapper in the same Bun
process using mocked auth/session, personal-access, conversation-source, store
and tenancy seams, deterministic clocks/UUIDs and logged SHA-256 calls.
Returned `undefined` vs response status/headers/body, every mocked call in
order, SHA-256 calls, store arguments (scope/claim/insert), `Date.now` and UUID
effects matched exactly (0 diffs) across path/query/method/configuration/auth
precedence, preview/create body validation, source 404/409/500/throw/invalid
JSON/shape/turn-mismatch/hash-mismatch/valid flows, offer replay/conflict/
source-change/insert receipt/replay/conflict, list rows, recipient offer/result
ownership and snapshot-integrity paths, claim body gate/offer/claim outcomes and
thrown store/auth seams folding into the disabled reply. Two malformed stored
states outside the route contract (undefined `claimedAt`/source fields) were
not included.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `workRunTransferRoutePlan` (authenticate) | 1.354 us | `workRunTransferRoutePlan` (pass) | 1.230 us |
| `workRunTransferRoutePlan` (method 405) | 1.328 us | `workRunTransferRoutePlan` (unavailable 404) | 1.632 us |
| `workRunTransferSourceStatus` (200) | 0.709 us | `workRunTransferSourceVerify` (hash) | 0.875 us |
| `workRunTransferOfferReplay` (match) | 8.746 us | `workRunTransferOfferReplay` (conflict) | 5.350 us |
| `workRunTransferOfferReply` (valid) | 4.238 us | `workRunTransferResultGate` (valid) | 1.357 us |
| `workRunTransferResultReply` (valid) | 4.534 us | `workRunTransferListReply` (2 items) | 3.386 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `workRunTransferRoute` preview source valid (mocked seams) | 30.913 us | 50.903 us | 1.65x |
| `workRunTransferRoute` create insert (mocked seams) | 52.943 us | 80.829 us | 1.53x |
| `workRunTransferRoute` claim valid (mocked seams) | 26.925 us | 50.095 us | 1.86x |
| `workRunTransferRoute` list results (mocked seams) | 3.242 us | 13.192 us | 4.07x |

Route/path segmentation, UUID/query/method/configured precedence, recipient vs
operator auth gating, recipient branch/hash selection (including list
short-circuit), claim body gating, request-validation error selection, source
response status and verification gates, snapshot hash gates, offer match/
replay/insert/receipt projections, owner equality, result/offer reply payload
field order and list wrapping now run in `work_run_transfer_route.blood`.
TypeScript retains Request/Response construction, URL parsing/query presence,
bounded body reads, conversation DO fetches, WebCrypto HMAC recipient hashing
and SHA-256, store/D1 persistence, existing Zod schema validation in
`work-run-transfer.ts` (explicitly out of this wave), clocks
(`Date.now`), random UUIDs, thrown errors and async orchestration. Reused
instead of duplicating: `conversation_admissions.blood` ordered JSON/field
helpers (`ca_field_*`, `ca_opt_field`, `ca_str_json`, `ca_num_json`,
`ca_raw_json`), `slack_forms.blood` JS number formatting through
`ca_num_json`, `control_auth.blood` `constant_time_equal` and
`abi.blood` JSON/UTF-16 helpers. The module adds no top-level wasm
initialization. The wrapper cost is dominated by the mocked async seams and
existing WebCrypto SHA-256/HMAC digests; the additional fixed wasm crossings
are ~10–28 us in the mocked wrapper benchmark and negligible against D1/store
and conversation DO I/O.

Verification for this wave: `bun run build:blood` produced 16,587,215 bytes
(sha256 `29f5c9dd1cc85310a70731b59f1f79e48c1e3646de678f4104f3ad1875d87ef4`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,288 tests (6 new); targeted `bunx vitest run
test/auth-signup.test.ts` passed 23 tests / 1 file; `bun test tests` passed
1,418 tests / 188 files; `bun run typecheck`, `bun run check:quality`,
`bun run check:config` and `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Wave added on 2026-12-25 (workspace-access ingress decisions)

A 220-check differential run compared the archived `git archive HEAD`
`src/workspace-access-ingress.ts` with the Blood-backed wrapper in the same Bun
process, with deterministic crypto nonces and mocked D1/channel resolution,
conversation stubs, Slack fetch and errors. Responses (status, ordered headers,
exact HTML and body text), forwarded fetch URLs/methods/headers/body field
order, Slack private replies and call timelines matched exactly (0 diffs)
across: 18 action-classification payload shapes (arrays/objects/null/primitives);
144 channel-ownership combinations (all five resolution states, D1
bound/invalid/unavailable rows, tenancy present/absent, undefined/null/empty/
strict/legacy/other modes, legacy/namespaced/missing/non-string keys and
team/channel undefined/empty/matched edges); 24 connect-page routes and
submissions, each comparing both response and call timeline (encoded/malformed/
extra/missing paths, http/https protocols, GET/lowercase/HEAD/PUT,
matching/missing/mismatched origins, missing/wrong/case-variant/parameterized
content types, valid/missing/malformed/duplicate/oversized bodies,
200/410/422/500 forward responses and fetch throws); and 10 action-handler
scenarios (undefined payload, missing bot
token, invalid value/actor, legacy success, 403/500 refusals, thrown stub,
namespaced denial and omitted thread).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `workspaceAccessIngressIsAction` | 3.584 us | `workspaceAccessIngressActionPlan` (valid) | 4.824 us |
| `workspaceAccessIngressActionPlan` (reject) | 0.787 us | `workspaceAccessIngressChannelOwns` (resolved) | 1.716 us |
| `workspaceAccessIngressChannelOwns` (unbound) | 0.975 us | `workspaceAccessIngressLinkRefusal` | 0.504 us |
| `workspaceAccessIngressTargetPath` | 0.892 us | `workspaceAccessIngressLinkMessage` | 0.850 us |
| `workspaceAccessIngressPage` (no form) | 3.962 us | `workspaceAccessIngressPage` (form) | 7.794 us |
| `workspaceAccessIngressSubmissionType` | 0.584 us | `workspaceAccessIngressSubmission` (valid, 2048-char key) | 16.369 us |
| `workspaceAccessIngressConnectRoute` (GET) | 1.986 us | `workspaceAccessIngressConnectRoute` (POST) | 1.964 us |
| `workspaceAccessIngressForwardPlan` (410) | 0.736 us | `workspaceAccessIngressSubmitPayload` | 4.554 us |
| `workspaceAccessIngressLinkPayload` | 1.109 us | | |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `isWorkspaceAccessAction` | 0.005 us | 3.632 us | 690.8x |
| `channelOwnsConversation` (legacy key, no D1) | 2.340 us | 2.171 us | 0.9x |
| `workspaceConnectPage` (GET page) | 2.595 us | 12.571 us | 4.8x |

The ingress action/target/actor classification and validation, channel
ownership precedence, private-link refusal/path/message projections, connect
page form/script/CSP/header rendering, urlencoded content-type and body
validation/normalization, route precedence, forward-response status mapping and
ordered submit/link payload descriptors now run in
`workspace_access_ingress.blood`. TypeScript retains Slack signature/canary
pre-checks, D1 resolution via `resolveChannelAgent`/`tenancyMode`, conversation
stub fetches, Slack replies, bounded request body reading/`TextDecoder`,
`randomWorkspaceAccessCapability`, `URL`/`Response` construction, logging and
async orchestration. Reused instead of duplicating: `workspace_access.blood`
validation helpers, `work_turn_link.blood` conversation-key pattern and form
decoding, `conversation_key.blood` percent decoding,
`workspace_profile.blood` encodeURIComponent, `tenancy.blood` key
parsing/prefix/mode, `control_plane.blood` JS string coercion,
`slack_forms.blood` number formatting, `conversation_admissions.blood` JSON
helpers and `abi.blood`. The module adds no top-level wasm initialization. The
legacy-mode allowance site for the removed `tenancyMode(env) === "legacy"` line
was deleted from `scripts/check-tenancy-boundaries.ts` (tenancy scan: 489 files,
17 allowlisted sites, 0 violations); no quality baseline was raised.

Verification for this wave: `bun run build:blood` produced 16,504,880 bytes
(sha256 `77d5d0f4bab91f0409e09db16874bc772adbd9d4ca2823104c6d2d64de6ffc8e`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,292 tests (10 new); targeted `bunx vitest run
test/tenancy-boundaries.test.ts test/agent-settings.test.ts
test/workspace-access.test.ts` passed 33 tests / 3 files; `bun test tests`
passed 1,418 tests / 188 files; `bun run typecheck`, `bun run check:quality`
(lint ratchet 741 existing identities; strict types 165 existing diagnostics;
DRY 43/355 at 40 and 29/262 at 50; telemetry; file size 4 existing) and
`bun run check:config` exited 0; `bun run build:ui && bun run
check:client-bundle` exited 0; `bun run test:workers` was left to parent
integration.

### Wave added on 2026-12-25 (GitHub workflow-run validation and projection decisions)

A 55-scenario differential run compared the archived `git archive HEAD`
`src/github-workflow-runs.ts` with the Blood-backed wrapper in the same Bun
process using mocked fetchers, fresh `Response` bodies and request inspection.
Repository/commit/token validation, fetch call counts, request URL/method/
redirect/headers/AbortSignal, provider repository identity failures, redirect
and error-status handling, ISO `updated_at` edges (fractions, offsets, 24:00,
date normalization, pre-epoch, lowercase `z`, 64-character cap), page bounds,
invalid-row filtering, duplicate run IDs, empty pages, truncation, name
trimming/control rejection/code-point limits, field order and
`GitHubWorkflowRunsError` name/message/code matched exactly (0 diffs).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 1000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm |
| --- | ---: |
| `githubWorkflowRunsConstants` | 2.946 us |
| `githubWorkflowRunsRequestPlan` (valid) | 12.210 us |
| `githubWorkflowRunsRequestPlan` (invalid) | 1.341 us |
| `githubWorkflowRunsRepositoryGate` | 0.828 us |
| `githubWorkflowRunsResult` (2 rows) | 22.108 us |

Same-process wrapper comparison (warmed, median of 7 rounds, mocked fetcher
returning a fresh 200 JSON `Response`):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `readGitHubWorkflowRuns` (valid, mocked fetch) | 160.729 us | 264.348 us | 1.64x |

Repository URL-to-slug extraction, commit/token validation, the workflow-run
GET request plan, repository identity gate, provider page validation,
push/SHA/repository row matching, nested ISO timestamp parsing, run schema
projection via the existing workspace GitHub CI schema, duplicate rejection and
truncation projection now run in `github_workflow_runs.blood`. TypeScript
retains GitHub network I/O via `readGitHubReviewRepository` and fetch,
`Headers`/`AbortSignal`/`readBoundedJsonResponse` and body cancellation,
response gate delegation, `GitHubWorkflowRunsError` construction/throw mapping
and async orchestration. Reused instead of duplicating: `github_review_source.blood`
(new public shared GET plan, authorization, lowercase-equality helpers and
existing response gate), `workspace_github_ci.blood` (new public run-schema
validator, run URL and public page limit), `workspace_repository.blood`
commit predicate, `conversation_admissions.blood` ordered JSON helpers,
`slack_forms.blood` number formatting and `abi.blood` helpers.

Verification for this wave: `bun run build:blood` produced 17,235,531 bytes
(sha256 `1d0d586febc73f76c74766d89183f3c9fb3440ac7e562dc56aefb051068f555d`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,351 tests (7 new in
`github_workflow_runs_tests.blood`); targeted `bun test
tests/github-workflow-runs.test.ts` passed 5 tests; `bun test tests` passed
1,426 tests / 189 files; `bun run typecheck`, `bun run check:quality`
(tenancy 505 files / 17 allowlisted / 0 violations; lint ratchet 1,312 files
with 741 existing identities, no new debt; strict types 165 existing
diagnostics, no new debt; DRY 43/355 at 40 and 29/262 at 50; telemetry; file
size 4 existing no growth) and `bun run check:config` exited 0;
`bun run build:ui && bun run check:client-bundle` exited 0; `bun run
test:workers` was left to parent integration.

### Wave added on 2026-12-25 (root workspace-access catalog and status decisions)

A 358-scenario differential run compared the archived `git archive HEAD`
`src/workspace-access.ts` with the Blood-backed wrapper in the same Bun process,
including a second 6,000-check randomized matrix of URLs, provider/connection
catalogs, Slack messages, status JSON bodies and projections through mocked
`fetch`. The matrix covered zod-equivalent provider/connection defaults,
trimming, URL/protocol/origin/safe-destination rules, duplicate catalogs,
provider prefix/URL workspace resolution (IPv4/IPv6/punycode hosts, dot
segments, backslashes, ports, credentials, query/hash), Slack link extraction
and ambiguity, key boundaries, fetch descriptor header order/byte limits,
status outcome mapping, body-cancel behavior, duplicate keys, redaction,
property-name rejection, array-index names, projection field order/dedupe/scalar
filtering, the `total` collection collision, 100-row slicing with full-row
validation, and the 32 KiB `JSON.stringify` UTF-16 length gate. Results, fetch
arguments/header order and cancel counts matched exactly (0 diffs).

Direct Blood decision calls via the typed backend (Bun 1.4.4, macOS arm64,
warmed, 5000 iterations, median of 7 rounds, microseconds per call):

| Operation | Blood via wasm |
| --- | ---: |
| `workspaceAccessRootProviders` | 5.393 us |
| `workspaceAccessRootConnections` | 8.572 us |
| `workspaceAccessRootResolve` (URL lookup) | 7.924 us |
| `workspaceAccessRootUrlFromSlack` | 9.374 us |
| `workspaceAccessRootValidKey` | 0.441 us |
| `workspaceAccessRootStatusPlan` | 4.631 us |
| `workspaceAccessRootStatusBody` (20-row projection) | 79.014 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7 rounds):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `workspaceStatusProviders` | 1.012 us | 5.394 us | 5.33x |
| `workspaceStatusConnections` | 1.328 us | 8.627 us | 6.50x |
| `resolveWorkspaceStatus` | 0.337 us | 8.005 us | 23.74x |
| `workspaceURLFromSlack` | 1.741 us | 9.666 us | 5.55x |
| `validWorkspaceKey` | 0.225 us | 0.437 us | 1.95x |
| `readWorkspaceStatus` (20-row projection, mocked fetch) | 92.885 us | 152.181 us | 1.64x |

Root constants/regex patterns, Slack field-order projection, provider and
connection catalog validation, provider workspace-ID resolution, Slack link
canonicalization/single-workspace selection, key validation, status fetch
descriptor, response outcome mapping and status body parse/redaction/projection/
size gating now run in `root_workspace_access.blood`. TypeScript retains
WebCrypto capability generation, fetch/bounded response reading, `TextDecoder`,
`AbortSignal` timeouts, `Response` handling/body cancellation, error swallowing
and orchestration. Reused instead of duplicating: `workspace_access.blood`
`valid_workspace_access_key`, `abi.blood` JSON/trim/UTF-16/whitespace/hex
helpers, `conversation_admissions.blood` ordered JSON/object helpers,
`slack_forms.blood` `js_number_to_string` and `workspace_team_store.blood`
`wts_js_lowercase`. The WHATWG https URL subset covers origin/pathname/
credential/hash semantics used by the policy, including IPv4, IPv6 compression
and punycode labels; JSON duplicate keys are normalized last-wins before
redaction, and the size gate counts JavaScript JSON.stringify UTF-16 units.

Verification for this wave: `bun run build:blood` produced 16,715,439 bytes
(sha256 `e1c28a2e57a2171068b8cc7922819042e547886f0cd807a8f623260a5c9ad8d2`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,320 tests (10 new in
`root_workspace_access_tests.blood`); `bun test tests` passed 1,426 tests / 189
files; `bun run typecheck`, `bun run check:quality` (tenancy 497 files / 18
allowlisted / 0 violations; lint ratchet 741 existing identities, no new debt;
strict types 165 existing diagnostics, no new debt; DRY 43/355 at 40 and 29/262
at 50; telemetry; file size 4 existing no growth) and `bun run check:config`
exited 0; `bun run build:ui && bun run check:client-bundle` exited 0;
`bun run test:workers` was left to parent integration.

### Wave added on 2026-12-25 (scheduled alert decisions)

An 18-scenario differential run compared the archived `git archive HEAD`
`src/alert-scheduling.ts` with the Blood-backed wrapper in the same Bun process
using mocked source-collection, Settings DO and Slack posting seams. Scenario
effects (ordered Settings requests and bodies, threshold and escalation posts,
JSON response bodies, parsed log events/fields) matched exactly (0 diffs):
healthy checks with threshold alerts, empty aggregates, lease response variants
(missing fields, null cap, string cap, non-array active, invalid JSON), single
and multiple source failures with reported-metrics absent/zero/equal/higher/
lower/string/boolean/non-finite values, plural/unicode/escaped escalation
messages, caught Error and non-Error post failures, reservation failures,
threshold post failures and invalid metrics JSON fallback. Explicit null JSON
response bodies are refused at the Blood boundary (both paths reject; the
refusal class replaces the previous accidental property-access TypeError rather
than silently proceeding).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `alertSchedulingConstants` | 1.850 us | `alertSchedulingSourceLogs` (empty) | 2.671 us |
| `alertSchedulingSourceLogs` (failure) | 7.291 us | `alertSchedulingCheckRequest` | 5.296 us |
| `alertSchedulingEscalationPlan` (post) | 6.122 us | `alertSchedulingEscalationPlan` (suppressed) | 3.390 us |
| `alertSchedulingEscalationFailureLog` | 1.594 us | | |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7
rounds, 2000 iterations, mocked seams):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `checkAlerts` (healthy, two threshold alerts) | 1.736 us | 10.669 us | 6.15x |
| `checkAlerts` (one failure, escalates) | 3.207 us | 25.188 us | 7.85x |
| `checkAlerts` (one failure, suppressed) | 2.882 us | 21.853 us | 7.58x |

Metric/event/path constants, ordered source-failure/partial logging descriptors,
the check request plan (metrics key order and leases cap/active normalization),
the source-failure escalation high-water gate, reservation/alert payload
formatting and the failed-post log descriptor now run in
`alert_scheduling.blood`. TypeScript retains source collection, Settings DO
transport, Slack posting, clocks, error-string coercion, logging I/O, Response
construction and async orchestration. Reused instead of duplicating:
`conversation_admissions.blood` `ca_empty_object`/`ca_set`/`ca_opt_field`/
`ca_field_string`/`ca_field_number`/`ca_input_object`, `provider_catalog_cache.blood`
`provider_catalog_number_value`, `slack_forms.blood` `js_number`/
`js_number_to_string` (plus `ca_str_json` in the Blood tests) and `abi.blood`
JSON/text helpers.

Verification for this wave: `bun run build:blood` produced 17,253,920 bytes
(sha256 `9874d9058bac41204c49ed69aeedbd8c2144de4a6588782b658c452dd722bf11`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,362 tests (13 new in
`alert_scheduling_tests.blood`); targeted `bunx vitest run
test/scheduled-alerts.test.ts` passed 5 tests and `bun test tests/alerts.test.ts`
passed 8 tests; `bun test tests` passed 1,426 tests / 189 files; `bun run
typecheck`, `bun run check:quality` (tenancy 507 files / 17 allowlisted legacy
sites / 0 violations; lint ratchet 1,314 files / 741 existing identities, no new
debt; strict types 165 existing diagnostics, no new debt; DRY 43/355 at 40 and
29/262 at 50; telemetry; file size 4 existing no growth) and `bun run
check:config` exited 0; `bun run build:ui && bun run check:client-bundle`
exited 0; `bun run test:workers` was left to parent integration.

### Wave added on 2026-12-25 (alert-delivery decisions)

A 6,849-case differential run compared the archived `git archive HEAD`
`src/alert-delivery.ts` with the Blood-backed wrapper in the same Bun process
using fresh env/alert objects and a mocked global `fetch`. It covered severity
exactness, escalation-vs-notice routing, nullish escalation fallback including
empty-string precedence, token/channel truthiness and JS coercion, message
special-character escaping, ordered body bytes, fetch success/rejection/non-OK
swallowing, and getter-based env/alert access order (including throwing channel,
token and message getters); outcomes and property access matched exactly
(0 diffs).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `alertDeliveryConstants` | 1.354 us | `alertDeliveryEscalates` | 0.571 us |
| `alertDeliveryRoute` (post) | 1.586 us | `alertDeliveryRoute` (skip) | 0.850 us |
| `alertDeliveryPayload` | 1.958 us | | |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7
rounds, mocked fetch):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `postAlert` (escalation) | 0.211 us | 4.362 us | 20.63x |
| `postAlert` (notice) | 0.218 us | 4.249 us | 19.53x |
| `postAlert` (skip, no token) | 0.090 us | 1.412 us | 15.60x |
| `postAlert` (fetch throws) | 0.753 us | 4.833 us | 6.42x |

Alert severity classification, escalation-channel routing with nullish-only
fallback, token/channel delivery gate, Slack request descriptor, emoji prefix,
authorization header value and ordered JSON body now run in
`alert_delivery.blood`. TypeScript retains env field reads (preserving original
access order and the second `SLACK_BOT_TOKEN` read inside the best-effort try),
`fetch` I/O, error swallowing and async orchestration. Reused instead of
duplicating: `workspace_check_registration.blood` Slack post URL/method/
content-type constants, `conversation_admissions.blood` ordered-object and
optional-field helpers, `control_plane.blood` `ctrlp_js_string` and `abi.blood`
JSON helpers.

Verification for this wave: `bun run build:blood` produced 17,234,549 bytes
(sha256 `a96fdc27d5f595b3c173a2063522c9a5e93c526e3bce303b742a4ef785f2e24a`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,353 tests (4 new in
`alert_delivery_tests.blood`); `bun test tests/alerts.test.ts` passed 8 tests;
`bunx vitest run test/scheduled-alerts.test.ts` passed 5 tests; `bun test tests`
passed 1,426 tests / 189 files; `bun run typecheck`, `bun run check:quality`
(tenancy 507 files / 17 allowlisted legacy sites / 0 violations; lint ratchet
741 existing identities, no new debt; strict types 165 existing diagnostics, no
new debt; DRY 43/355 at 40 and 29/262 at 50; telemetry; file size 4 existing no
growth) and `bun run check:config` exited 0; `bun run build:ui && bun run
check:client-bundle` exited 0; `bun run test:workers` was left to parent
integration.

### Wave added on 2026-12-25 (Slack command decisions)

A 294-check differential run compared the archived HEAD snapshot
(`git show HEAD:src/slack-commands.ts`) with the Blood-backed wrapper in the
same Bun process using fresh mocked `SlackCommandServices` and recorded reply
text, callback calls and thrown-error mappings. Coverage included all 60 command
strings in warm/cold modes; model catalogue variants (empty, failing, deprecated,
unavailable, embedding, non-chat, custom nested ids, suggestions); session list
filtering/sorting/ties, child and wrong-directory exclusion, page/prefix/exact/
invalid-id selection and recheck failures; 19 status state fixtures across
warm/cold (general/valid/invalid workspace bindings, source recovery/checkpoint/
failure lines, progress/attention/settlement/retry combinations, overdue
observation, queue bounding/escaping/non-string fields, errors), four workspace
profile seams; form empty/multiple/throwing/answer/cancel paths; memory scopes,
forget parsing, refusals and missing store; 20 setup URL forms (absolute,
default/custom port, dot segments, query/hash removal, relative/empty/invalid
fallbacks, non-special schemes); 17 quota/error regex cases including newline
and 20-character window boundaries; and throwing callbacks, review/workspace/repo
paths. Replies, effects, callback ordering and error text matched exactly
(0 diffs). The original `src/slack-commands.ts` was 655 lines; the wrapper is
369 lines and no baselines were raised or changed.

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `slackCommandHelp` | 1.378 us | `slackCommandRoute` | 0.582 us |
| `slackCommandErrorReply` | 0.705 us | `slackCommandSetupReply` | 1.931 us |
| `slackCommandModelsPlan` | 4.855 us | `slackCommandModelView` | 5.878 us |
| `slackCommandSessionsPrepare` | 12.703 us | `slackCommandSessionTarget` | 7.272 us |
| `slackCommandStatusPanel` | 21.487 us | `slackCommandFormPlan` | 10.738 us |
| `slackCommandMemoryRender` | 2.115 us | | |

Same-process TypeScript-to-Blood wrapper comparison (warmed, 2000 iterations,
median of 7 rounds, mocked services, microseconds per command):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `!help` | 0.804 us | 2.903 us | 3.61x |
| `!status` | 3.941 us | 20.408 us | 5.18x |
| `!model` | 3.580 us | 12.040 us | 3.36x |
| `!model opencode/deepseek-v4.1-flash#high` | 1.760 us | 11.434 us | 6.50x |
| `!sessions` | 5.414 us | 14.272 us | 2.64x |
| `!answer 2` | 13.935 us | 13.628 us | 0.98x |
| `!unknown x` | 0.491 us | 1.259 us | 2.56x |

Command routing, setup URL redaction, runtime/error/argument plans, model
catalogue/active/view/suggestion selection, session filtering/sorting/selection,
status/queue/source/question rendering, memory parsing/rendering and form
precheck/plan/answer decisions now run in `slack_commands.blood`. TypeScript
retains storage and workspace-profile reads, Slack/OpenCode callback I/O,
clocks, Error/String extraction, Promise orchestration and effect ordering.
Reused instead of duplicating: `slack_command_format.blood` (model refs, clean
args, model list/suggestions, session choice), `slack_forms.blood` (form cards,
hints, answer parsing and confirmation text), `adapters_slack.blood` (mrkdwn
escaping and bounded UTF-16 prefix), `work_progress.blood` (progress/attention
labels), `workspace_source_checkpoint.blood` (restore-failure/checkpoint failure
display and short commit), `workspace_repository.blood` (binding validation),
`workspace_review_summary.blood` (ISO instant formatting),
and `abi.blood`
(JSON, UTF-16 and JS trim helpers).

Verification for this wave: `bun run build:blood` produced 17,670,008 bytes
(sha256 `eb5068abc2f96ac857a93bb9594b02c0bd20c30e7b4afad3ad079babded69c6a`);
`blood check && blood lint` exited 0 (`ok: check` / `ok: 0 lint findings`);
`bun run test:blood` passed 1,355 tests (6 new in `slack_commands_tests.blood`);
targeted `bun test` for the Slack command/format/form/workspace-command suites
passed 84 tests / 4 files; `bun test tests` passed 1,426 tests / 189 files;
`bun run typecheck`, `bun run check:quality` (tenancy 507 files / 17 allowlisted
legacy sites / 0 violations; lint ratchet 1314 files / 741 existing identities,
no new debt; strict types 165 existing diagnostics, no new debt; DRY 43/355 at
40 and 29/262 at 50; telemetry; file size 4 existing no growth) and
`bun run check:config` exited 0; `bun run build:ui && bun run
check:client-bundle` exited 0; `bun run test:workers` was left to parent
integration.

### Wave added on 2026-12-25 (automation timing decisions)

A 2,348-scenario differential run compared the archived `git archive HEAD`
`src/automation-timing.ts` (imports rewritten to this checkout's modules) with
the Blood-backed wrapper in the same Bun process using a deterministic UUID
stub. Schema `safeParse` outcomes and issue lists/messages matched exactly
across valid/invalid timing, cron normalization, strict-key, count, revision,
UUID, enum and length cases; `savedRule` outputs/rules/errors matched across 14
inputs × 8 prior shapes × 5 clocks × 2 destination URLs (unchanged/revision/
effectiveAt/ruleID/default-policy/cadence/v2 schedule/cron failures); and
`previewRuns` outputs/errors matched across daily and cron inputs × 5 zones ×
6 clocks × 4 processed cursors, including DST gaps/folds, invalid/empty cron,
missing future occurrence, counts and all error strings. A separate Unicode
cron-normalization check matched `toUpperCase` for `é ß ﬁ` (`É SS FI`).
Returned JSON, errors and issue structures matched exactly (0 diffs).

Direct Blood decision calls (Bun 1.4.4, macOS arm64, warmed, 5000 iterations,
median of 7 rounds, microseconds per call):

| Operation | Blood via wasm | Operation | Blood via wasm |
| --- | ---: | --- | ---: |
| `automationTimingNormalizeCron` | 0.996 us | `automationTimingCadence` | 1.033 us |
| `automationTimingSameSchedule` | 4.637 us | `automationTimingSavedRulePlan` | 8.748 us |
| `automationTimingPreviewPlan` | 3.588 us | `automationTimingPreviewProject` | 3.740 us |

Same-process TypeScript-to-Blood wrapper comparison (warmed, median of 7
rounds, 2000 iterations, deterministic UUID stub, Intl planner included):

| Operation | Original TS | Blood via wasm | Ratio |
| --- | ---: | ---: | ---: |
| `savedRule` (unchanged) | 45.285 us | 57.208 us | 1.26x |
| `savedRule` (changed) | 45.103 us | 57.059 us | 1.27x |
| `previewRuns` (daily) | 387.439 us | 419.001 us | 1.08x |
| `previewRuns` (cron ×3) | 1433.195 us | 1460.106 us | 1.02x |

Cron normalization, cadence selection/key order, same-schedule comparison,
saved-rule plan/descriptors, preview rule/count plan, preview result field
order/description and error precedence now run in `automation_timing.blood`.
TypeScript retains the zod schema declarations (with the cron transform
delegated to Blood), Intl schedule validation/planning and cursor computation,
`crypto.randomUUID`, planner loop orchestration, error throwing and storage
wiring. Reused instead of duplicating: `automation_cron.blood` `cron_parse`,
`conversation_admissions.blood` `ca_empty_object`/`ca_set`/`ca_opt_field`/
`ca_field_string`/`ca_field_number`/`ca_strict_option_eq`/
`ca_truthy_field`/`ca_js_string_option`, `provider_catalog_cache.blood`
`provider_catalog_number_value`, `slack_forms.blood` `js_number` and
`abi.blood` `trim_js`/JSON/text helpers.

Verification for this wave: `bun run build:blood` produced 17,512,931 bytes
(sha256 `482ab0e1a5121b1563b87614a66a2c3bc1b7a9ad671c6e695fa1e5a19dc219e6`);
`blood check && blood lint` reported `ok: check` / `ok: 0 lint findings`;
`bun run test:blood` passed 1,393 tests (6 new in
`automation_timing_tests.blood`); targeted `bun test
tests/automation-schedule.test.ts tests/blood-backend.test.ts` passed 25 tests
/ 2 files and `bunx vitest run test/workspace-automation.test.ts` passed 8
tests / 1 file; `bun test tests` passed 1,426 tests / 189 files; `bun run
typecheck`, `bun run check:quality` (tenancy 515 files / 17 allowlisted legacy
sites / 0 violations; lint ratchet 1,322 files / 741 existing identities, no
new debt; strict types 165 existing diagnostics, no new debt; DRY 43/355 at 40
and 29/262 at 50; telemetry; file size 4 existing no growth) and `bun run
check:config` exited 0; `bun run build:ui && bun run check:client-bundle`
exited 0 (`7 assets`); `bun run test:workers` was left to parent integration.

### Slack command compatibility and workspace review selection

The Slack command adapter uses the host's WHATWG URL serialization and locale
collation. Blood removes queries and fragments from both absolute and relative
locations, filters sessions and orders them by recency while preserving the
host order for ties. It truncates fractional milliseconds for the ISO fallback
and signals invalid dates before profile or session reads. The adapter realizes
the native date error. Against the implementation before `e28d29e0`, 453 checks
matched: 320 setup links, 100 session lists and 33 timestamp cases. The tests
include Unicode domains, invalid ports, equal timestamps and date range limits.

`workspace-review-selection.ts` now shares the three `workspace_review.blood`
operations already used by `workspace-review.ts`. Both routes use one adapter.
All 141 comparisons matched the previous selection helper, including duplicate
query parameters, malformed receipts and stale heads. A warmed Bun benchmark
of a valid query, receipt and head together measured 10.18 µs before and
31.26 µs after (median of seven rounds of 2,000 iterations).

### Automation webhook route

`automation_webhook_route.blood` supplies route constants, HMAC domain messages,
credential paths, lowercase token decoding, proof and scope validation, ingress
and settings decisions, ordered forwarding plans and error responses. It reuses
the tenancy parser and prefix, `is_conversation_key`, `safe_decode_text`,
`parse_digits_number`, `hex_value_lower`, ordered JSON helpers, automation paths
and webhook skew and error constants. The public TypeScript exports are unchanged.
The route reads constants once at module initialization. The host handles
Request/Response, bindings, clock, bounded streams, codecs, WebCrypto, randomness,
and conversation stub I/O. Only presence and encoded length cross the boundary
for the master key. The host fills the reserved first payload field after
verification, avoiding a second JSON round trip for up to 64 KiB of signed text.
Settings JSON stays in the host; its truthiness is the only fact the plan needs.

A temporary Bun harness compared `git show 43acb69f:src/automation-webhook-route.ts`
with the migrated route: 408 comparisons matched, including status, response
headers and text, request body consumption, stub calls and serialized field order.
Cases included both credential issuers, scope and method precedence, query and
media types, skew and delivery boundaries, invalid UTF-8, BOMs, size limits,
opaque settings and forwarding failures. Local Bun 1.4.4 median microseconds per
request (HEAD → Blood, two warm-ups then seven alternating batches, stubbed DO):
GET rejection 1.2 → 3.7, settings GET 3.3 → 5.3 (1,000 each), signed `{}` 151.9
→ 155.0 (200), signed 64 KiB 187.7 → 203.6 (100). These include Request creation
and response consumption; they exclude network and real DO latency.

`bun run build:blood`: 17,519,438 bytes, zero imports, SHA-256
`12f090a7c6ab4f5bd0e20cccb4bdaedee522f3de9ebb01fe2585b9dc796f2d60`.
`check:blood` passed with zero lint findings; `test:blood` passed 1,397 tests
(10 new). Targeted Bun tests (automation webhook route, automation delivery,
GitHub review webhook and Blood backend) passed 21 tests; the automation webhook
Workers suite passed 12, including its simulated receipt failure. Typecheck passed.
`bun run check:quality` passed without baseline changes.

### Slack intake mailbox (2026-12-25)

`blood/backend/slack_intake.blood` owns admission and normalized identity field
order, mailbox naming, duplicate/conflict and capacity decisions, receipt
retention, stable queue ordering, retry reservations, dispatch authorization
against current bindings, acknowledgement classification, completion and
pruning. The 18 `slack_intake_*` exports use the existing JSON ABI.
`src/slack-intake.ts` retains its four public exports and runs the planned
effects through the existing clock, Web Crypto, storage transaction, alarm,
access, fetch, timeout and logging interfaces. A claim reserves its wake before
fetch; completion checks sequence and attempt before applying writes.
The obsolete TypeScript legacy-mode allowance was removed.

The host passes row indices in place of pending event bodies during queue
decisions, then restores the selected input before writing the claim. This
keeps up to 32 large bodies out of the sort. Transport limits unknown JSON
nesting beyond the readable schema and reversibly encodes isolated UTF-16
units so normalized event bytes survive a Wasm round trip. The request byte
limit precedes JSON parsing.

Compared with `43acb69f` in Bun using fixed clocks and mock storage and fetch:
115 checks, zero differences in the compared paths, stub names, response
status/headers/body, ordered storage operations, alarms, stored JSON and
dispatch requests. Cases included capacity, retention boundaries, large and
malformed input, deep unknown fields, lone surrogates, tenancy, retries and
terminal outcomes. A local benchmark on macOS arm64, Bun 1.4.4, measured the
median of five warmed rounds of 200 requests including response consumption:

| Empty mailbox, µs/request | Previous TS | Blood via Wasm |
| --- | ---: | ---: |
| Accept synthetic mention | 40.99 | 85.66 |
| Read status | 2.98 | 8.99 |

These measurements include host serialization and mock storage. Production
Durable Object latency and CPU under load remain unmeasured.

`bun run check:blood`, `build:blood` and `test:blood` passed (1,400 tests,
13 Slack intake tests). The rebuilt Wasm has zero imports, 17,751,293 bytes,
SHA-256 `deb5b28e92d0eefce6b99b6dd9a107bd20cc3ab631ccb331535a91a9e913fe75`.
Targeted Bun suites (`blood-backend`, `slack-auth`, `slack-forms`) passed 30
tests; Workers (`slack-intake`, `slack-routing`) passed 21. Typecheck and
quality passed with unchanged baselines. Full integration gates run separately.

### Wave added on 2026-12-25 (GitHub ticket intake)

`ticket_intake_parse` distinguishes an opened delivery from a forwarded record
by the presence of `configured`. Deliveries accept absent or null bodies,
default missing labels to `[]` and keep the first 64 valid names. Records
require an explicit body and an array of valid label strings. Both use
`ti_valid_issue_number` from `ticket_intake_work.blood`, the GitHub review
source comparison against an ASCII target, and shared field, JS trim and
UTF-16 helpers. The host bounds wire nesting beyond the deepest label object
and round-trips lone surrogates through unused BMP units when needed.
`ticket_intake_render` uses `raw_field_or_null` to preserve JSON.stringify
escaping and number spelling in the ordered issue data and the prompt.
The other two exports normalize repository URLs and format receipt keys.
The rebuilt module has zero imports.

A same-process Bun differential against `git show 28d24101:src/ticket-intake.ts`
matched 4,599 cases, including absent/null fields, malformed labels, safe
integer bounds, Unicode case folding, controls, CRLF, UTF-16 boundaries,
lone surrogates, deep extra metadata and exact JSON and prompt strings.

Warmed Bun 1.4.4, macOS arm64, median of seven rounds of 3,000 calls
per wrapper (µs per call, short issue with one label):

| Operation | Original TS | Blood via wasm |
| --- | ---: | ---: |
| Repository normalization | 0.106 | 0.431 |
| Receipt key | 0.104 | 0.237 |
| Delivery parsing | 0.537 | 11.236 |
| Record parsing | 0.446 | 3.850 |
| Issue JSON | 1.687 | 5.169 |
| Triage prompt | 1.104 | 2.953 |

The wire conversion adds overhead on these small inputs. `bun run build:blood`
produced 18,040,968 bytes (SHA-256
`8b421ae2904a476527ccfc95540363d73548094acbb296abe06bbe303666237e`).
`bun run check:blood` passed with existing Slack command lint advice.
`bun run test:blood` passed 1,413 tests including five new ticket tests.
The targeted Bun suites passed 28 tests.
The ticket-intake Workers suite passed six tests. Typecheck and quality passed
without ratchet changes. Separate comparisons matched on 265 numeric boundary
cases and on a record with all text and label limits filled simultaneously.

### Wave added on 2026-12-25 (Slack workspace context)

`slack_workspace_context.blood` owns retry matching and retained workspace
recovery. `slack_workspace_retry` accepts UTF-8 text and returns a boolean.
`slack_workspace_context_plan` finds the first current turn, examines the
preceding 20 positions for the same session and five requester fields, and
returns those candidates newest first. It scans the last 30 user messages
in chronological order, including empty entries in the limit. Only authored
text goes through the shared provider and link parser in
`root_workspace_access.blood`. The host hashes the selected original prompts
with queue delivery and supplies the ordered digests to
`slack_workspace_context_result`. The last link for each digest wins.
A signed URL takes precedence on its own turn; an empty signed URL skips
that turn without falling back to its digest. The portal maps null to
undefined and retains the two existing TypeScript exports.

At base `9d821e07`, a temporary Bun differential against
`git show HEAD:src/conversation/slack-workspace-context.ts` matched 3,696
retry inputs and 1,656 history lookups. Median microseconds per call over
five warmed runs, before → after: retry (50,000/run) 0.02 → 0.96, signed
URL without messages (5,000/run) 0.53 → 9.91, one retained URL including
WebCrypto (1,000/run) 37.01 → 40.16. The history call serializes the
projected turns and message text before Blood applies the retention limits;
larger histories can cost more.

`build:blood` produced 18,149,069 bytes, zero imports, SHA-256
`23ea07bb35072f5cbdf12a8fabe76db4a11b5574a3f64d489dcea321d13c57b4`.
`check:blood` passed with 85 existing advisories in `slack_commands.blood`.
`test:blood` passed 1,416 tests. The Slack Bun suites passed 145 tests.
Workers workspace access, conversation Slack adapter and routing passed
35 tests. Another 180 differential cases matched both the result and the
ordered WebCrypto digest inputs. Typecheck and quality passed with unchanged
ratchets.

### Slack notice rendering and GitHub review URLs

`slack_notices.blood` builds the ordered fallback text and Block Kit payload
for generic notices, pending stop requests and stop outcomes. It reuses
`mrkdwn_escape` and `has_verified_stop`. The portal quotes lone UTF-16 units
for transport: plain text retains those units, while the mrkdwn renderer
retains the original UTF-8 replacement behavior. All 1,145 comparisons with
the prior wrapper matched, including literal escape tokens, Unicode, empty
context, queue presence and verified-stop precedence. A queued stop request
took 1.13 µs before and 2.99 µs after in Bun (median of seven warmed rounds
of 2,000 calls).

The preview adapter uses the platform URL parser to supply a pathname to
`github_review_preview.blood`, which removes its first character and handles
binding and repository selection. This removes the partial URL parser. All
360 URL checks matched: valid paths used `new URL(...).pathname.slice(1)`
as the reference, and malformed inputs matched the pre-port handler's error
name, message, code and input with mocked request and network boundaries.

Cron normalization now expands the multi-character uppercases omitted by
Blood's simple Unicode mapping. Comparing all 3,037 code points for which
Bun's uppercase and lowercase mappings differ from the source in at least
one direction found 94 mismatches before the change and zero after. The
75 expansion entries use the simple uppercase result as their key, so Greek
lowercase and titlecase forms share entries.

### Slack workspace review

`slack_review_gate` takes raw argument bytes and two flags (reader available,
read failed). An empty reply requests one read. TypeScript invokes the reader
and reports failure without forwarding diagnostics. `format_slack_workspace_review`
takes `SlackWorkspaceReview` JSON and returns UTF-8 text. Blood checks the observed
commit and tree, shows the first six current checks in input order, and verifies
publication and evidence links. Code spans use the evidence UTF-16 slicer before
Slack escaping. The 3,800-unit limit applies to the complete bound review.

Against `91a53c49`, 642 Bun comparisons matched, including split emoji, command
errors, invalid links and the 3,799/3,800/3,801-unit boundary. With pending, stale
and retained publications, warmed median time over five rounds of 200 calls rose
from 11.19 to 41.33 µs for one check and from 319.08 to 747.76 µs for 80 checks.

### Slack message receipts

`acknowledgeSlackReceipt` uses five scalar Slack ingress exports for target
eligibility, message presence, direct versus threaded routing, engagement (204)
and reaction success. Only flags and the engagement status cross into Wasm.
The host trims text after the target check, cancels the probe body before
reacting, posts `eyes` on the original timestamp, and logs failures. A parsed
Slack error includes HTTP status in the log; fetch and decode failures omit it.
`already_reacted` counts as success only on an HTTP success.

Against `git show a7f01101:src/slack-receipt.ts`, 2,304 stubbed cases matched
for requests, cancellation, logs and rejections. Bun 1.4.4 median µs/call
(before → after, two warm-ups and seven alternating batches): blank message
0.088 → 0.089 (50,000), unengaged thread 0.606 → 0.621 (2,000), successful
DM 5.51 → 4.62 (500). These small timings exclude network latency and vary
with local load.

Wasm: 18,057,715 bytes (+782), zero imports, SHA-256
`d76e6debfca509bef29a93eda482e5ec03a4180d1e50da5c5338c0ab0a5f189b`.
Blood check and lint passed, as did 1,427 Blood tests, 38 targeted Bun tests,
typecheck and quality checks with unchanged baselines.

### Slack interactivity

`slack_interactivity.blood` supplies the button routes, confirmation templates,
timeout, private feedback and exact rejection allowlist once at startup. It
reuses the control-plane decision and error constants. The per-request gate
receives only the existing Slack approval verdict and three booleans. Ownership
and actor checks still precede membership lookup; membership failures precede
form validation. The host retains credentials, opaque fields (including owned
`undefined` answer fields), native parsing, coercion and UTF-16 slices, Slack
escaping, HTTP, exceptions and telemetry. Only confirmed responses retire controls.

A temporary Bun 1.4.4 harness compared `git show a7f01101:src/slack-interactivity.ts`
against the migration with mocked ownership, access, fetch, dispatch and logging.
All 896 ordered traces matched, including native errors, malformed actions,
scoped decisions, missing fields, wrong channels, private rejection messages,
update failures and block truncation. Median microseconds per form interaction
(before → after, two warm-ups then seven alternating batches of 500, including
fixture creation): accepted 22.48 → 25.99, ownership denied 2.21 → 2.65, unknown
upstream error 16.72 → 26.18. These local timings exclude network latency.

`build:blood` produced 18,064,967 bytes with zero imports, SHA-256
`2a6b770b4ddd529c79808f16e9fcdb8f0d510e61a28107d1dca92c76515fdc71`.
`check:blood` passed with zero lint findings; `test:blood` passed 1,429 tests
(five new). Seven targeted Bun suites passed 60 tests. Typecheck and
`check:quality` passed without baseline changes.

### Slack canary routing

`slack_canary_plan` in `blood/backend/slack_canary.blood` gates configuration
and UTF-8 size, selects event and button candidates, and decides what follows
each ownership call. It reuses the thread ownership validators, tenancy key
parser and prefix, and workspace access action. The host parses forms and JSON,
projects scalar facts, and owns the callbacks, responses and single 1,200 ms
deadline. As before, timing out does not cancel an in-flight ownership operation.

Only a valid root mention can claim after a negative lookup. Replies and buttons
only look up ownership. A positive lookup bypasses cutover validation. The
timestamp grammar requires 9–13 seconds digits without leading zeros and six
fraction digits, so comparing length and then equal-width strings preserves
every microsecond. A non-boolean lookup or unacknowledged claim returns 503.

Against `git show 0c0ac8f9:src/slack-canary.ts`, 8,156 cases matched on status,
headers, body and ordered ownership calls. Bun 1.4.4 median µs/probe before →
after (stubbed ownership, two warm-ups and seven alternating batches of 1,000):
ignored bot 0.76 → 4.13, owned reply 1.21 → 7.21, new claim 1.74 → 7.68,
owned button 1.68 → 7.63. These timings include JSON ABI overhead and exclude
network latency.

Wasm: 18,074,799 bytes (+17,084), zero imports, SHA-256
`f71f2012b1c5396988a2444b03b219918972312ad5501f787332e89c921e5935`.

### Automation source index

`src/automation-index.ts` uses `src/blood/api-automations.ts` to call
`automation_index` for owner checks, routing, scan selection, archival and
page composition. `automation_index_expired` compares timestamps as doubles.
The host retains storage calls, request parsing and response construction.
A failed archive leaves the start marker unset. Cleanup uses the provisional
namespace so a concurrent pin survives. Valid ASCII keys use native sorting;
unexpected legacy keys use the shared UTF-16 comparator.

Against `28d24101`, 1,208 Bun comparisons matched, including malformed
agents, missing timestamps, page overlap, storage failures and 100-row batch
boundaries. In seven warmed rounds of 200 calls, median time in µs changed
from 1.56 to 1.19 for ownership, 7.14 to 20.12 for a mocked page and 155.29
to 61.30 for archiving and pruning 101 rows. These exclude network latency.
### Private workspace forwarding

`src/workspace-peer.ts` obtains the route, bearer requirement, body limit,
timeout and failure statuses from `workspace_peer.blood` via the file-tools
portal. Only a configured flag crosses this planning boundary. The existing
bearer check runs before an unavailable-origin response. The registry and
peer share a loopback parser; only peers accept padded ports or a final slash.

All 1,260 comparisons against `28d24101` matched for status, body consumption
and forwarded requests, including the 8,192 and 106,496 byte limits. Timings
were noisy: alternating 16 warmed rounds of 80 mock forwards with collection
before each round gave medians of 20.6 µs before and 28.6 µs after.
### Private Slack workspace replies

`workspace_access_ingress.blood` supplies the ephemeral reply plan, missing
credential error, unfurl flags and strict acknowledgement verdict. The host
retains the token, message and actor fields, and the literal response read
arguments because Bun includes the expression in its TypeError for JSON null.
All 216 mocked comparisons against `28d24101` matched, including request body
order, lone surrogates, transport failures and malformed acknowledgements.
Seven warmed rounds of 100 mock deliveries measured 7.46 → 8.79 µs median.
### Project setup collector policy

`src/workspace-project-setup-policy.ts` uses the setup routes portal and
`workspace_check_collector.blood` to validate token length, alias and character
facts, collector UUID, approval byte limit and runner platform. The binding
values for API and MCP tokens stay on the host. The existing approval parser
runs before the platform decision. All 652 comparisons against `28d24101`
matched, including the 8,192-byte boundary, Unicode whitespace and omitted
runner. Seven warmed rounds of 200 valid approvals measured 34.12 → 34.90 µs
median including the existing digest calculation.

### Slack access

`slack_access.blood` runs after the existing Slack actor verdict and refusal
log. It reuses tenancy parsing and prefix construction, requests binding,
channel and selected-user checks in order, then decides whether the phase
requires current membership. Only explicit null bypasses policy verification.
The host keeps credentials, directory and Slack HTTP, timeout, callbacks and
native list operations. Reading the directory result's policy stays inside the
retry boundary; malformed lists reject only when the plan reaches them.

A temporary Bun 1.4.4 differential against `git show cccee6b7:src/slack-access.ts`
matched all 890 outcomes and ordered traces (fixed log timestamps), including
absent and null policies, malformed results, tenant/channel mismatches, actor
refusals, all phases and paged membership. Median microseconds per call with
mocked I/O, fixture setup and tracing (two warm-ups, seven alternating batches
of 500, before → after): legacy 1.25 → 2.92, null policy 4.32 → 6.26,
selected intake 4.68 → 12.14, selected dispatch 6.65 → 15.01. The staged
checks add Wasm calls to preserve native short-circuit errors.

`build:blood` produced 18,071,536 bytes with zero imports, SHA-256
`87dbb000a4aefeb227ce54dc0090f54f2f5e41d0a93ef2733ca2c2ffd43671a0`.
`check:blood` passed with zero lint findings; `test:blood` passed 1,434 tests
(five new).
Seven targeted Bun suites passed 97 tests. Typecheck and quality passed without ratchet changes.

### Slack automation destination

`slack_destination.blood` checks the seven registry fields, matches the
conversation and scope with `is_conversation_key` and
`automations_same_scope_values`, builds the thread URL, and verifies Slack's
identity and permalink responses. The host enforces the 4,096-code-unit
limit before JSON parsing, checks token presence before calling the existing
Slack actor verdict, and owns credentials, abort signals, HTTP and bounded
response parsing. The portal projects only the fields needed from Slack.
JSON-escaped string contents preserve lone UTF-16 surrogates; scope lengths
are measured before escaping. Missing binding IDs remain distinct from null.

A temporary Bun 1.4.4 differential against
`git show 056d0ca1:src/slack-automation-destination.ts` matched 1,283
outcomes including field order, environment reads, mocked fetch traces and
errors. Median microseconds per call before → after (two warm-ups, seven
alternating batches of 1,000, or 150 for mocked verification): authorized
resolution 1.69 → 6.61, team denial 1.43 → 4.32, view 0.16 → 1.91,
verification 20.40 → 26.25. The additional serialization and Wasm calls
cost most on the synchronous paths.

`build:blood` produced 18,083,716 bytes with zero imports, SHA-256
`fe9b54f57ae1a4b60881052ed01bc10e601f37c7436bdfe9d07ea73acdd559cf`.
`check:blood` passed with zero lint findings; `test:blood` passed 1,437
tests (three new). Five targeted Bun suites passed 36 tests.
Typecheck and quality passed without ratchet changes.

### Workspace revision snapshot builder

`workspace_revision_snapshot.blood` owns the revision identity, commit
framing, snapshot fields, file and object limits, and Git tree plan.
The grant path validator already enforces the same ASCII grammar, protected
names, 240-byte ceiling and 32 components. The planner groups siblings by
folded name, accepting a repeated directory only with identical spelling.
The flat node list ends with the root. Each node lists file indices and
child nodes in launch order; its sorted headers point back into those two
result arrays. A directory sorts with a trailing slash, while an ASCII
filename sorts as if terminated by NUL.

The host checks native shape, own properties, UTF-16 and typed arrays in
read order. It copies sources only after collision checks, executes the
existing concurrent digest calls, packs raw OIDs and bytes, and sends the
ordered objects to the existing snapshot verifier. Only metadata and OIDs
cross the new ABI. The verifier still receives the full snapshot.

Against `git show cb5ca1a6:src/workspace-revision-snapshot.ts`, 518
differential cases matched, comparing serialized results or error names and
messages, digest inputs in call order, verifier input, and selected getter
traces. Cases included SHA-1 and SHA-256, malformed UTF-16, byte limits,
source mutations and a 64-file, 32-component tree. Median Bun microseconds
before → after (two warm-up batches, seven alternating measured batches):
path 0.14 → 0.32 (100,000 calls), empty 140.66 → 138.42 and eight files
313.37 → 288.90 (300 calls), 64 files 2385.94 → 2703.54 (80 calls).
Files were 128 bytes across four directories. Timings varied under load;
the boundary adds encoding and plan allocation.

`build:blood` produced 18,130,273 bytes with zero imports, SHA-256
`e6db753fd95ea3442f44a3207cb3da4059777dc84832a2a3c531ccd511f11746`.
Blood check and lint passed with zero findings, 1,441 Blood tests passed
(four new), and three targeted Bun suites passed 50 tests. Typecheck and
quality passed without ratchet increases.

### Slack policy store

`slack_policy_plan` in `blood/backend/slack_policy_store.blood` uses the tenancy
ID validator and Slack allowlist matcher. The host runs D1, Durable Object
storage, environment reads, UUID generation, hashing and HTTP responses.
Internal reads without a save skip D1. A saved policy must pass strict shape
checks before the internal scope comparison. Only writes require uniqueness,
mode consistency, exact DM agreement and bound IDs, all before checking the
revision. Browser reads hide stale bindings; internal scope changes return 409.

The host supplies `JSON.stringify` scope strings and hashes the original
`[bound, channels, revision, operator]` tuple. Blood returns selected row indices
in database order. The write receipt preserves submitted ID order and uses
schema field order, while reads use binding order and put `userIDs` first.

Against `git show 1dcb6adb:src/slack-policy-store.ts`, 1,793 mocked cases
matched on response bytes, status, headers, thrown errors and ordered D1,
storage, UUID and digest calls. Bun 1.4.4 median µs/call before → after
(two warm-ups, seven alternating batches of 500, four bindings, real SHA-256):
missing internal 1.10 → 2.85, configured internal 2.93 → 17.29,
browser read 22.45 → 41.83, save 45.53 → 69.48. These include the JSON ABI
and exclude remote I/O.

Wasm: 18,101,390 bytes (+26,591), zero imports, SHA-256
`9068f29988e571de5481d33e38d0a8eb2c57315ffc8c3def1293d280219dff52`.

### Automation schedule

`automation_schedule.blood` compiles the validated local clock or five-field
cron into calendar and clock masks. It shares the cron parser and matching
rules, the automation timing error text and the Gregorian civil date helper.
Only the compact pattern crosses as JSON. The remaining exports take scalars:
`schedule_start` advances the processed cursor or pauses the search;
`schedule_day` and `schedule_minute` resume after the previous result
(NaN starts a pass and marks exhaustion); `schedule_disposition` applies
activation, end-of-year-9999, direction and five-minute lateness gates.

`src/automation-schedule.ts` retains Zod, native date validation and Intl.
It runs the forward pass before the backward pass, samples offsets around
each requested day and submits only the first successful round trip in
descending offset order. A rejected first fold consumes that minute; a gap
or skipped day resumes the search. No timezone database, host imports or
per-search mutable state are required in Wasm.

### Agent automation pages

`agent_automations.blood` checks cursor multiplicity, registry size and
continuation, validates schedule shape and classifies settled reads. The host
uses `automationSource` and `AUTOMATION_PAGE_SIZE` from the shared index.
It checks size before inspecting keys and completes registry validation before
calling any conversation. The ABI takes scalar facts; full schedule objects
stay in TypeScript, preserving extra fields and source order. The cached JSON
contract supplies errors, timeout, cache policy and the legacy discovery flag.

Rejected reads (including malformed schedules) are unavailable. Only a
successful JSON null can trigger provisional cleanup. The host awaits that
best-effort delete and keeps the registry cursor even on an empty page.

Against `b457a0b1`, 37 mocked cases matched on response or exception and
ordered settings/conversation calls. Bun 1.4.4, microseconds per request,
range of three run medians (two warm-ups then seven alternating batches of
200 per implementation; mocked fetch, real Response and AbortSignal):

| Case | Original | Blood |
| --- | ---: | ---: |
| Foreign cursor | 3.80–12.00 | 3.87–13.25 |
| Empty registry | 4.59–18.29 | 4.52–5.45 |
| One schedule | 8.14–17.26 | 8.34–24.90 |
| Twelve mixed reads | 38.74–89.11 | 50.32–153.54 |

These local timings were noisy and exclude network latency. Standalone build
on that base: 18,111,370 bytes (+1,132), zero imports.

### Workspace manager authority

`src/workspace-authority.ts` skips non-session actors and calls
`activeBrowserAgent` once for a session. Responses and missing selections
return `undefined`; thrown lookup errors propagate. The team portal sends
only the requested, active and optional bound tenant/agent ID pairs and the
selected role to `workspace_manager`. Requests, environment bindings, cookies
and actor metadata stay on the host.

`workspace_authority.blood` uses tenancy's exact `AgentRef` equality. The
active pair must match before admin can win. Every other role requires a
matching personal binding for owner. The host maps a null decision to
`undefined`. The standalone Wasm build has zero imports and is 18,128,330
bytes (+16,960 from `e5c07f27`).

Against that revision, 198 mocked cases matched on return or thrown error
and lookup count and arguments. The harness also checked for secret markers
in portal inputs. Bun 1.4.4 timings below are ranges of three run medians
in microseconds per call, with two warm-up and nine measured batches of
3,000 calls per implementation, alternating order. The mock excludes
storage and network time. JSON and Wasm add overhead for active selections.

| Case | Original | Blood |
| --- | ---: | ---: |
| Bearer | 0.082–0.113 | 0.085–0.098 |
| Missing active | 0.113–0.737 | 0.110–0.155 |
| Bound admin | 0.117–0.300 | 2.194–9.504 |
| Bound owner | 0.120–0.124 | 1.470–7.678 |
| Tenant mismatch | 0.112–0.121 | 1.800–2.292 |

### Workspace owner identity

`workspace_authority.blood` supplies the missing-tenancy error and returns
either `null` or the ordered field names for the owner hash. The workspace
team-store portal passes JavaScript truthiness flags and three f64 values,
using NaN for non-numbers to prevent Wasm coercion. Blood checks the full
signed safe-integer range. D1, `JSON.stringify` of the original values and
`sha256Hex` stay on the host, preserving even unpaired UTF-16 surrogates.

A temporary differential against `da30357b` matched all 120 cases with
mock D1, comparing SQL, bindings, digest bytes, results and exceptions.
Cases included absent authority, database failure, absent rows, falsy and
non-string IDs, fractional and non-finite dates, and safe-integer boundaries.
Bun 1.4.4 median microseconds per call (two warmups, nine measured batches
of 1,000, alternating order, mock D1 and real WebCrypto): missing row
0.160 → 0.509; valid owner 1.809 → 2.865. These timings exclude D1 latency.

### Workspace project setup report ingress

`workspace_project_setup_ingress.blood` matches the collector path, checks
access and configuration in order, decodes the key with `wcc_setup_key`,
and selects collector replies or the actor forwarding plan. The new ABI
takes raw path, method and key text plus flags. The host retains bearer
verification, configuration lookup, bounded reads, fatal UTF-8 and JSON
decoding, report parsing, digest computation, HTTP and exception handling.
It compares the collector ID before reading the approval digest and passes
only equality flags. A route miss still returns `undefined` synchronously.

A temporary Bun differential against `bbfe9782` matched 480 cases across
24 paths and 20 scenarios, checking synchronous misses, status, headers,
body, call order, forwarding arguments and exceptions. It mocked config,
stream reads, report parsing, hashing and forwarding. Bun 1.4.4 median
microseconds per call (two warmups, nine measured batches of 1,000,
alternating order): route miss 0.035 → 0.892, unauthorized 0.836 → 2.113,
mocked success 2.206 → 3.195. These timings exclude actor latency.

### Agent display names

`src/agent-name.ts` uses the existing browser-compatible work portal alongside
the name quota methods. The host checks the JS type and reports the raw
Cc/Cf/Cs/Zl/Zp property match to `agent_name_accepts_raw` before NFC or UTF-8
encoding, preserving unpaired surrogate rejection. It then supplies NFC text,
the L/N/Extended_Pictographic match and the public literal limit (64) to
`agent_name`. Collapsing whitespace cannot change that match. Blood uses
`collapse_text`, counts Unicode scalars and returns the label or zero bytes
for rejection. Both settings and the Worker use this path. All seven browser
entry points retained identical Bun metafile input sets against `379fcd17`;
settings and workspace already loaded the shared Wasm runtime.

A temporary Bun 1.4.4 differential matched 1,199,656 cases against `379fcd17`:
every single code point, every UTF-16 unit between text, 20,000 mixed strings,
long inputs and non-strings. Median µs/call (three warmups, eleven alternating
batches of 20,000): decomposed accented label with spaces 0.526 → 0.727,
64 tree pictographs 1.604 → 2.547, lone surrogate rejection 0.022 → 0.024.

### Agent name route

`agent_name_route.blood` takes binding and ownership facts, the method and
pathname, body shape and the changed-row count via `api-agent-name-route.ts`.
Home selection takes precedence even when it matches the default. A separate
unowned default allows only a read without suggestion discovery. The browser
caller still checks delegated roles and the selection epoch. Session IDs,
credentials, suggestion payloads and the previous label stay in the host.

The host reuses tenancy validation and name normalization. It queries verified
ownership before reading a body (4096 bytes, 5 seconds) and preserves the one
conditional D1 update checking the previous name, owner and verified email.
Blood selects errors including conflicts for any count other than one.

A temporary Bun 1.4.4 differential against `47d15f2f` matched 3,852 cases
(status, headers, response bytes, body consumption, SQL/binds and suggestion
calls with mocked effects). Median µs/request before → after, three warmups
then eleven alternating batches of 3,000: personal GET 2.28 → 2.33,
rename 15.35 → 14.65, default GET 2.25 → 2.36, missing binding 2.15 → 2.32.
These timings exclude live D1 and provider latency.

### Agent name suggestions

`agent_name_suggestion.blood` chooses the quota schema and empty-request
default, checks managed credential cardinality, plans quota approval and
routes the result. Failed reads always return 503. Only mutations expose
409/429, and PUT can reach Settings without approval so the existing quota
transaction can allow a limit reduction. POST requires a live model before
reservation. Blood builds the fixed provider JSON in wire order, including
`reasoning_effort` only for Luna, and validates completion facts and the
one- or two-word grammar.

`api-agent-name-suggestion.ts` passes scalar facts, method, model and Unicode
classes. The host reuses the quota schemas, model list and `normalizeAgentName`.
It checks key syntax and rejects NFC key echoes before passing text to the
shared normalizer. Printable ASCII keys contain no whitespace, so collapsing
spaces cannot create a new match. The host keeps the provider store, key,
revision headers, grants, bounded HTTP reads, cancellation and response
serialization. The suggestion ABI never receives a credential or grant.

A temporary Bun 1.4.4 differential matched `b6899ad0` on 2,565 cases
including malformed inputs, mixed Unicode, store and live-model failures,
quota errors and provider replies. It compared status, headers, response
bytes, exceptions and ordered mock calls including request bodies. Median
µs/request before → after (three warmups, eleven alternating batches of
3,000): invalid POST 1.32 → 1.60, GET 5.85 → 6.13, successful POST
21.54 → 21.73. No live provider or Settings latency was measured.

### Wave added on 2026-12-25 (workspace team routes)

`workspace_team_request` plans team, bootstrap and Slack operations before
the host reads a body. Its second phase checks object shape before tenant
or invitation role. Bootstrap shares the directory store's action allowlist.
Only team routes validate the request tenant; bootstrap and Slack retain
their caller-supplied scope. The portal passes ASCII control fields and
presence flags. Request parsing, opaque JSON, Settings calls, D1 rows and
selector assembly with JavaScript `join` stay in TypeScript.

An omitted selector discovers hints, retaining duplicates and input order
while isolating each lookup failure. Null and empty selectors return no
options. Explicit selection bypasses hints and propagates lookup errors.
A 403 suppresses options before JSON parsing. Only a live member or admin
with a truthy incarnation reaches the ordered agent query.

Against `git show c2d70706:src/workspace-team-route.ts`, 2,632 Bun cases
matched with mocked Settings and D1. Comparisons included status, headers,
body text and consumption, returned options, thrown names and messages,
outbound payloads and ordered binding calls. Cases covered malformed JSON,
4,096/16,384-byte limits, invalid UTF-16, tenant boundaries, roles,
incarnations, rejected hints and duplicate tenants.

Median microseconds per mocked call before → after (two warm-up and seven
alternating measured batches of 300): members GET 5.19 → 10.03, bootstrap
invite 15.30 → 19.75, selected options 3.72 → 8.99, six hints 25.81 → 45.61.
The extra JSON calls add overhead per lookup. These timings exclude real
binding latency.

The 18,114,950-byte Wasm has zero imports and SHA-256
`a534e733bc1649c526b9ff84986b34dcfc3f58392e47cb3e44a6181fba436f51`.
Blood check and lint passed, as did 1,445 Blood tests (four new) and 25
targeted Bun tests across four suites.

### Workspace setup report forwarding

`workspace_setup_report_forward.blood` supplies the cached POST plan, decides
whether to read an upstream acknowledgement, and returns 503 on either
mismatch or 200 on success. A zero result after comparing request IDs asks
the portal to read the expected digest. The existing offline setup parser
validates and orders the acknowledgement fields before comparison.
TypeScript keeps binding lookup, path interpolation, opaque body serialization,
native JSON errors and response construction. Non-OK responses pass through
unread with their identity intact.

Against `12043d6c`, 5,670 mocked Bun cases matched on binding arguments,
getter order, response identity, body consumption, headers, status, text
and errors. Cases included malformed replies, unpaired surrogates, cyclic
bodies, BigInt and injected failures. Median microseconds per call before
→ after (two warm-ups, seven alternating batches of 500): upstream 503
0.38 → 0.44, matching acknowledgement 3.23 → 5.57, request ID mismatch
2.89 → 3.08. These measurements exclude binding latency.

The 18,117,007-byte Wasm has zero imports and SHA-256
`a97107e604c2eddfbaefc4070c5d9cb30548262aa880b7e10eceb332ab3b4710`.
Blood check, lint and 1,447 tests (two new), 18 targeted Bun tests,
typecheck and quality checks passed.

### Agent preferences route

`agent_preferences` accepts UTF-8 JSON and returns a JSON plan (`-2` for
an unreadable envelope or unknown step, `-1` for insufficient output).
`gate` checks agent scope, snapshot validity and method in order. `revision`
authorizes reading the live-model header. `select` checks the projected
request keys, expected version, model, streaming and polling. `repository`
and `branch` map validation failures to field errors. `finish` compares
the five normalized preferences and the network and policy change flags,
returning the current view or a single incremented version.

The host keeps the explicit public projection, native exceptions, header
and body reads, clock and serialized save. It calls the existing Blood
repository, Internet and owner-policy validators in order, and uses
`changedPolicy` before merging owner overrides. The new ABI never receives
the full settings, onboarding record, raw repository input or arbitrary
nested request values. The host preserves JSON property order and own
`undefined` values in the save object.

Against `f1b80234`, 3,369 mocked Bun cases matched on method, body and
header reads, save keys and values, errors, response status, headers and
text. Median microseconds per call before → after (two warm-ups, seven
alternating batches of 500, no storage latency): GET 2.18 → 3.35, unchanged
PUT 11.09 → 20.97, changed PUT 11.59 → 20.71, stale PUT 2.95 → 7.39.
The extra JSON crossings cost up to about 10 µs in these measurements.

The 18,131,589-byte Wasm has zero imports and SHA-256
`19daaf726ab08907303b9353c8de4843673d673014796b5148897d39f978638f`.

### Agent Internet bounds route

`agent_internet_route` consumes UTF-8 JSON and returns a JSON action plan
(`-2` for malformed envelopes or unknown steps, `-1` for short output).
`operator` gates the tenant lookup, `access` checks membership before the
settings binding, and `dispatch` selects GET or a 16,384-byte, 5,000-ms read.
`forward` uses the host's JavaScript truthiness flag. The host reserializes
truthy JSON, including arrays and primitives, for the private PUT.

`gate` reuses the agent preferences scope and method checks. `validate`
requires exactly two keys and a safe integer `expectedVersion`; `compare`
checks the current version before the existing `parse_internet_policy`
export runs. `policy` maps its errors to 400. `finish` consumes the host's
ordered `JSON.stringify` equality flag, so a no-op avoids the clock and
write. On change, `increment` reuses preferences version arithmetic after
the host copies settings. Only scalar facts reach the route export.
The host retains opaque settings, the ordered `version`, `internetBounds`,
`internet` projection, HTTP, database access, clock and serialized storage.

A Bun differential against `f2218d2e` matched 1,024 mocked cases, including
response bytes, settings reads, binding access, forwarded bodies, writes and
rejections. Median local microseconds per request (original → port, seven
warm batches) were 1.78 → 3.79 for private GET, 3.14 → 9.78 for unchanged
PUT, 3.40 → 12.52 for a save, 1.88 → 5.88 for operator GET and 13.69 →
16.39 for operator PUT. These measurements include request construction
and mock I/O. The 18,137,946-byte Wasm has zero imports and SHA-256
`6997e1865c639c582a8e037d95b2658cf2c7f5ebd1bc4f24214a76039ec10afd`.

### Public agent tool route

The Worker classifies agent tools as `api` and checks the exact path after
body admission. Blood's `public_agent_tool_paths()` supplies both the cached
access table and the `agent_tool_route_matches` Wasm export. The host uses
the cached list for `isAgentToolRoute` and `backend.agentToolRouteMatches`.
Direct calls to `agentToolRoute` skip this check. `agent_tool_route_key` runs `safe_decode_text`,
consumes one leading BOM as the previous host decoder did, then applies
`is_conversation_key`. It returns JSON containing `key` or the 400 status
and error body. Invalid keys resolve before URL parsing or binding access.

The host parses the URL and passes only its pathname to `agent_tool_route_target`,
which strips one initial `/api` even in `/apiary` and prepends the conversation
origin. `agent_tool_route_omit_body` checks GET on the first probe and HEAD
on the second, preserving short-circuit getter order. The host keeps token
and header access, the request stream, response construction and binding
calls. Returning the fetch result directly preserves synchronous failures
and promise identity.

Against `55aa4094`, 5,040 mocked calls matched in Bun, including effect order,
throws, rejections, forwarded headers and body identity. Median microseconds
per call across seven warm 10,000-call batches with reused requests and mock
bindings (original → port): path match 0.017 → 0.179, malformed `%` 8.411 →
0.859, GET 3.849 → 2.038, POST 3.279 → 6.259. These local timings exclude
network I/O. The zero-import Wasm was 18,143,014 bytes, SHA-256
`6448a8dc18e41ecb40a5f1e1a377af9461d714d8fc56d7e786dcad23d3b7711f`.

### Agent provider route

`blood/backend/agent_provider_route.blood` shares `AP_PROVIDER_PATH`,
`safe_decode_text` and the turn-model segment grammar. `agent_provider_route`
classifies the raw GET path or decoded integration segments. `discard` still
consumes a bounded POST body. `agent_provider_body` checks field counts,
replacement IDs, device method and printable secret lengths.
`agent_provider_constants` supplies limits, header names and error responses.
`agent_provider_model` plans the Settings and live catalogue steps;
`agent_provider_select` uses scalar flags per entry to preserve short-circuit
approval, list order and duplicates.

`src/agent-provider-route.ts` owns streams, HTTP, headers, credentials, OAuth
codes, session hashing and command construction. It uses the host-only
`settings-usage-ledger` SHA-256 helper so even hex encoding keeps the digest
outside Wasm. The existing `isTurnModel` validates the candidate on a version
match. The host sets revision before parsing models and adds the live model
only after approval, then submits the Settings PUT.

Against `9c566f74`, 3,750 mocked Bun comparisons matched, including effect
order and errors. Median microseconds per call over seven alternating warm
1,000-call batches (original → port): GET 7.42 → 12.04, key POST 18.51 →
25.19, save 4.31 → 6.83, list 3.07 → 4.06. These local timings exclude
network I/O and vary with host load. The zero-import Wasm is 18,201,293 bytes,
SHA-256 `602bb1e145c9deb2c23a313553f74c0c633a169bb164bc768d40aae787140aee`.

### Agent provider store

`agent_provider_store.blood` uses the provider path and the existing tenancy
key helpers (via `src/agent-provider-store.ts`). The typed portal sends only
scalar facts, clock values, booleans and local integer tags. Blood checks the
next revision and UTF-16 ciphertext length, orders replacement and tombstone
slots, and selects the first OAuth expiry. The host keeps vault operations,
decrypted revision comparison, credential equality and the single storage put
that updates onboarding without advancing the preferences revision.

After listing, the host samples the clock once per OAuth entry. Blood orders
eligible local and desired slots, protecting pending account labels or limiting
workspace removals to managed integrations. The host waits for all removals
before projecting and installing entries against the original list. Blood
specifies blank refresh, zero expiry and the organization inclusion flag;
the host binds access, method and optional string organization locally.

Against `0790589e`, 4,564 mocked Bun comparisons matched, including errors,
clock reads and effect order. Median µs/call in seven alternating warm batches
of 1,000 (original → port): PUT 4.44 → 1.35, save 6.00 → 6.98, reconcile
1.93 → 13.78 (seven local and seven snapshot entries). Timings varied under
load and exclude real crypto, storage and network latency. Zero-import Wasm:
18,250,251 bytes, SHA-256
`d72ab6f2b5632bc1b364a536938a437404b11723a99f6fbed3aff353107576c6`.

### Browser agent access

`browser_agent_access.blood` gates session admission, session freshness before
lookup, and scope freshness after lookup. It selects the full home binding
only for an exact active tenant/agent match and reuses the tenancy parser to
defer namespaced conversations. The typed portal reads header names, cache
policy and error responses once. The host extracts the exact URL segment,
uses `safeDecode` and falls back to `requestTenantID`. Only that decoded
candidate and boolean facts cross the ABI. Session IDs, scope values, user
data, agent records, CSRF and HTTP stay on the host. Returning the original
selection preserves optional fields; switching still forwards the original
response and maps only promise rejection to unavailable.

Against `4e558b90`, 10,572 mocked Bun comparisons matched across all five
exports, including header and lookup order, missing and empty values, URL
escapes, response bytes and exceptions. Median µs/call (seven alternating
warm batches of 1,000, original → port): namespaced URL 4.17 → 0.78,
active 0.25 → 0.27, context 0.82 → 0.91, personal 0.28 → 0.34, switch
0.55 → 0.41. These exclude real I/O and CSRF generation. Zero-import Wasm:
18,252,043 bytes, SHA-256
`47233d593c2ba27d0795208a155183bd035fdbde7c039d6352782900fd9b367b`.

### Agent browser access grants

`agent_access_grant.blood` selects admin forwarding, internal reads, identity
checks, invalidation and revision-guarded writes. The store checks the pinned
identity before reading a body or returning mappings. Missing or changed
identity triggers invalidation; failed lookups propagate without a write.
POST compares all three recipient fields. A stale revision takes precedence
over overwrite and shape errors, and revoking an empty grant keeps its revision.

`api-agent-access-grant.ts` passes method, scalar facts and four candidate ID
strings. Blood reuses the branch grant parser's `cursor_string` helper and
tenancy validators. Its ordered field lists select the fingerprint inputs,
grant, recipient, browser access, receipt and log event. The host retains
email, headers, credential material, SQL, digests, UUIDs, clocks and Settings
I/O. One storage put writes state and audit together. Only after success does
the host log action, revision and previous revision.

A temporary differential against `744c03b2` matched 1,398 cases on response
bytes, headers, status, body consumption, exceptions and ordered mock effects
including SQL, bindings, storage, logs and Settings calls. Bun 1.4.4 median
µs/request before → after, three warmups then eleven alternating batches of
1,500 with mocked storage and D1: empty GET 3.99 → 4.27, successful PUT
31.28 → 32.49, authorized POST 22.83 → 24.01.

### Agent access selection store

`agent_access_store.blood` selects team, shared grant or scoped session routes,
checks stored choices before method dispatch, and gates the binding read on a
valid POST with a matching scope. Only a live binding matching the session,
user and Settings owner permits a write. `choice_failure` preserves the empty
403/405 responses and the ordered `code`, `error` conflict body.

`api-agent-access-store.ts` passes the route head, suffix length and alphabet
check, tenancy facts, string lengths (-2 null, -1 other non-string), presence,
truthiness and strict equality flags. The host retains session IDs, native URL
handling, binding parsing, request JSON, opaque extra fields, UUID generation,
storage, database and HTTP. The Settings queue still serializes compare-and-set.

A temporary differential against `036f20bd` matched 883 cases on status,
headers, response bytes, body consumption, exceptions and ordered mock
storage, UUID and SQL calls. Bun 1.4.4 median µs/request before → after
(three warmups, 51 alternating batches of 400, mocked storage): initial GET
2.43 → 2.56, successful POST 5.08 → 5.93. These local timings exclude real I/O.

### Browser agent access and switching

`agent_access.blood` checks binding and selection facts, plans shared reads,
and chooses the active reference, role source and switch revision. Each team
row supplies four comparison bytes (home, default, current selector, target).
The returned indices preserve discovery order and first matches. Home rows
are removed before deciding whether a default team hides the legacy grant.
A stale revision leaves the active agent null. An explicit null selects home;
the old undefined-revision comparison is preserved for missing fields.

`api-agent-access.ts` applies ordered field lists with the grant projection
helper. Only team selections include a role in active access. The host keeps
session IDs, headers, credentials, SQL, HTTP, and the actual scope and revision
values. It verifies ownership and reads the choice concurrently, then starts
grant and team reads in that order. Session discovery tolerates grant errors
and individual workspace failures. Personal access needs no shared queue.
Switching checks freshness before availability and posts a null revision for
home. The selection store still owns the serialized compare-and-set.

A temporary Bun differential against `fae695e9` matched 8,910 mock cases on
object keys and order, response bytes and headers, body consumption, errors
and ordered SQL and Settings calls. Bun 1.4.4 median µs/call before → after
(three warmups, 51 alternating batches of 400): active home 4.77 → 7.50,
session with three workspaces 57.52 → 43.94, team switch 110.15 → 140.02.
These timings include mock construction and recording. They varied across
runs under local load and exclude network and database latency.

### Identity health

`identity_step(step, yes)` consumes one boolean at a time. Start at 1
(secret present). Positive results request the next observation in
`IdentityStep`; 0 succeeds and negative codes select a public error through
`identity_detail`. Each request keeps its own step across awaits.

The host reads bindings lazily and uses `tenancyMode`, `authConfigured` and
`signupEnabled`. An explicitly disabled signup still requires accounts.
Blood requests the routing schema first and only requests the account schema
after routing succeeds on an account deployment. SQL, secrets and exceptions
stay on the host. The readiness endpoint retains its aggregate 200/503 status.

### Settings conversation registry

`conversation_registry.blood` selects summary, full list, body read or empty
405 from method, path and scope facts. An empty `agentPrefix` lists the
whole registry with just `key` and `lastSeenAt`. A nonempty prefix returns
stored rows intact. The host uses native stable sort with Blood choosing the
direction of the numeric timestamp difference. This keeps storage order on
ties and JS coercion for malformed timestamps.

`registry_write` checks key truthiness before delete, retain or verify.
Delete ignores branch input. Only an omitted branch reads the old label;
explicit values including null go through `branchReference` before the clock
or put. The portal applies Blood's field lists using the access grant projection
helper. Raw keys, labels and rows stay in JS, including non-string keys that
undergo native concatenation for storage. Storage and validation errors
propagate through the Settings queue.

A temporary mocked differential against `affda8ad` matched 2,688 cases on
body consumption, ordered storage calls, response bytes, headers, status
and thrown error names/messages. Bun 1.4.4 median µs/request before → after:
32 rows global 6.82 → 6.90, scoped 7.76 → 8.41, retain 1.72 → 1.85,
verify 3.83 → 4.01. These are medians of three runs, each with three warmup
and 21 alternating measured batches of 200. Local timings varied with load
and include mock setup and recording, with no real storage latency.

### Provider store read order

A follow-up checked observable method getters and failed reads across 72
cases against `0790589e`. The route now checks scope before reading storage,
reads the method after storage succeeds, and accesses `next.revision` first
so a null body produces the original native TypeError. All 72 traces matched
after the fix. Only method flags cross the ABI.

### Linear callback retries

`src/retry.ts` uses the policy portal and three scalar exports in
`linear_retry.blood` for the default budget, attempt and wait gates, and
linear delay. This differs from the fixed delays for turn failures. The
host invokes the callback, schedules timers and preserves the thrown value,
including `undefined` when no attempt runs.

Against the original helper, all 630 combinations of budgets, delays and
success positions matched on callback counts, timer values and return or
throw identity. Cases included fractions, infinities, NaN and nullish
options. With an isolated Wasm build, seven warmed rounds of 10,000 first
successes measured 0.45 → 0.54 µs median per call.

### Browser Work scope

`browser_work_scope.blood` plans browser dispatch after `activeBrowserAgent`.
Bearer requests bypass selection. Only GET `/api/models` can pass without
an active agent after selection. Slack and team routes precede member
restrictions. Member checks and ordinary Work routes ignore empty segments;
management routes retain their exact path and prefix rules. The webhook
handler still owns key validation and requires both header comparisons
before dispatch. Unknown route tags deny access.

Ordinary conversation paths decode the key once, matching `safeDecode`'s
single leading BOM removal. Registry keys are already decoded. Both reuse
`is_conversation_key`, the tenancy parser and agent prefix to require an
exact agent and nonempty suffix. Shared-tenant event requests without a
matching home tenant receive 204 to avoid a stream outliving its grant.

The typed portal sends method, pathname, role, active IDs and a tenant
match flag. Registry rows use projection tags (skip, basic, with branch).
Blood supplies admin flags, budget default, preference limits, index
eligibility and error plans. The host keeps credentials, session and scope
values, headers, request bodies, Settings and D1 effects, native errors and
HTTP responses. Branch validation uses the existing repository adapter.

Against `e8ff616c`, 7,075 mocked Bun comparisons matched across both exports,
including recorded effects, header reads, statuses, response bytes and
exceptions. Median µs/call (11 alternating warm batches of 3,000, original
→ port): events 2.57 → 1.16, review patch 2.95 → 1.36, provider models
0.78 → 1.21, unknown route 0.88 → 1.26, ten-row registry 19.71 → 8.54.
These timings exclude real I/O. Zero-import Wasm: 18,281,420 bytes, SHA-256
`f0cd78ff58899bc56b7c6fd8bc705c100f05f054e5b89739e945a1456b4d63f1`.

### Public authentication configuration

`auth_config.blood` exports ordered checks for the Slack and signup flags,
the signing-secret length gate, and the GET and 405 response plans.
The host evaluates each list lazily, keeps the public path literal type,
and calls the CHS trusted-origin resolver. Only the UTF-16 length crosses
the ABI; the signing secret and other environment values stay on the host.

An isolated build matched 62,232 comparisons against `60bbcb7e` for property
read order, exceptions, booleans, routing, response bytes and headers.
Seven warmed rounds of 10,000 calls measured median times of 0.03 → 0.22 µs
for an empty environment and 0.93 → 2.36 µs for configured signup.

### Conversation registry read order

A second comparison against `affda8ad` added observable method, URL and
timestamp getters and injected failures. All 1,215 traces matched after
deferring scope reads to lists and delete-path reads to valid POSTs.
The adapter now queries the Blood sort direction once per list and uses
native subtraction in the original operand order.

### Email authentication

`auth_email.blood` selects ordered plans from exact route and method matches.
The five limited POSTs check the durable limiter before configuration or body
reads. Verification bypasses body rewriting. Only a 200 email sign-up becomes
the pending response. Session hooks attempt provisioning before binding and
log each failure independently.

`api-auth-email.ts` passes scalar facts to Wasm. The host keeps credentials,
tokens, URLs, request and response bodies, CHS redirect validation, Better Auth,
mail, SHA-256, SQL and the clock. The verification insert must win before a
claimed link is forwarded. Throws, HTTP errors, redirect errors and parsed JSON
without `status: true` request best-effort release. Location takes precedence
over JSON; unparseable responses retain the claim. Missing database or token
still delegates directly to Better Auth.

A temporary mocked differential against `16185a5d` matched 4,000 cases on
response status, headers, bytes, thrown errors, body consumption, forwarded
requests and ordered effects including SQL bindings. No mail was sent.
Bun 1.4.4 median µs/request before → after: sign-up 5.91 → 6.28, ordinary
JSON POST 5.14 → 5.81, claimed verification 10.99 → 10.99 (three warmups,
21 alternating batches of 150). Timings include mock recording and exclude
network and database latency.

### Secret fields

`secret_fields.blood` shares the Slack form secret prefix and predicate.
`secret_vault_key` validates a raw field key and returns the vault name or
empty text. `select_secret_fields` takes only keys and hidden flags, rejecting
hidden secrets before the host reads answers. An empty selection preserves
the original answer object.

`src/secret-fields.ts` snapshots answers locally. `plan_secret_fields` receives
only selected keys, required/missing/text flags and UTF-8 byte counts. It checks
duplicates even for omitted fields and returns either an indexed error or the
ordered deletions and writes with receipts. TypeScript substitutes the local
title in required-field errors, throws `SecretFieldError`, and starts writes
concurrently after validation. A failed write rejects the batch; other writes
may still complete. Neither answer values nor form defaults cross this ABI.

### Tenant provisioning

`tenant_provisioning.blood` selects the session, tenant and agent steps from
presence and insert results. It supplies display-name precedence and limits,
the legacy key and suffix, creation flags and exact error messages. The
portal reuses tenancy validation and changed-row decoding. The provisioning
ABI receives only scalar facts. TypeScript keeps names and email private,
trims lazily, and slices at 200 UTF-16 units even across a surrogate pair.
SQL, clock, UUIDs, exceptions and failure telemetry stay on the host.

The conditional tenant insert precedes any owner lookup. An existing agent
bypasses key derivation. After either outcome of the conditional agent insert,
both callers use the ordered agent read-back. A missing winner fails once.

A temporary differential against `21e9f224` matched 5,000 mocked traces
(results, errors, clock, UUID, SQL and bindings) and 28 ID checks. Bun 1.4.4
median µs/call before → after: create 6.58 → 7.02, existing 2.82 → 2.78,
repair 5.32 → 6.37. These are medians of three runs with three warmups and
21 alternating batches of 300 calls each. Mock timings varied with load and
exclude D1 latency.

### Browser sessions and tenant bindings

`auth_session.blood` and `src/blood/api-auth-session.ts` validate identities
and binding fields, plan Settings routes and PUT inheritance, select the
first binding in tenant order, and enforce expiry, absolute and idle limits.
Bearer checks stop at the first match. Cookie requests resolve revocation,
user and tenant before checking the method, origin, secret and CSRF match.
A binding lookup exception closes access with 503. Blood names the next
effect and supplies the denial statuses, messages and Allow headers.

`src/auth-session.ts` keeps session IDs and their format check, raw headers,
credentials, HMAC inputs and outputs, timing-safe comparisons, Better Auth,
SQL, Settings I/O and HTTP responses on the host. The ABI passes presence
and match flags, public identity fields, method and numeric dates. Missing
dates use NaN. PUT distinguishes omission (inherit) from null (clear).

Against `e5c56e50`, 19,360 mocked Bun comparisons matched, including response
bytes, header and environment reads, storage effects and native errors.
Median µs/call over 11 alternating warm batches of 5,000 (original → port):
session window 0.020 → 0.048, stored binding 0.484 → 0.380, API bearer
0.278 → 0.560. These measurements exclude network and storage latency.
Zero-import Wasm: 18,289,934 bytes, SHA-256
`d288c8c389b5174045425f7c3e8102139ef22cb5d56ffa43681770cbb8d584db`.

### Slack OpenID Connect sign-in

`auth_slack.blood` plans route and method precedence, redirect and profile
validation, nonce reservation, callback checks, consumption, exchange, tenant
lookup, user resolution and session binding. `src/blood/api-auth-slack.ts`
passes flags, lengths and public status labels. A pending check uses `-1`;
the consume outcome distinguishes replay, success and storage failure.

`src/auth-slack.ts` keeps URL and cookie parsing, private field matching,
Web Crypto, vault access, Better Auth, SQL, HTTP, exceptions and audit data
on the host. The callback verifies the signature before parsing the payload,
then checks expiry, redirects and browser binding before consuming. Provider
errors and missing codes spend the nonce. Binding failure is audited before
sign-in success and does not invalidate the session.

Against `ac3152f4`, 1,100 mocked Bun comparisons matched, including two
requests per route case, effect and audit order, response bodies, headers
(random state nonce normalized) and thrown errors. Median µs/call across
11 alternating warm batches of 10,000 (original → port): configuration
0.715 → 0.925, identity 0.117 → 0.115. No external services were contacted.
Zero-import Wasm: 18,296,053 bytes, SHA-256
`1ae2e81cf7259d3be627c272fd5d03256b9ef4d20828ea5ceec3069af1e5070c`.

### Better Auth factory

`auth_factory.blood` supplies the session, cookie, password, verification,
limiter and hardening settings. It selects the first missing binding error
(TENANCY, APP_ORIGIN, BETTER_AUTH_SECRET), accepts either session cookie
name and translates the signup and limiter flags into Better Auth options.
`src/blood/api-auth-factory.ts` decodes the static defaults once. Its Wasm
calls take only presence or match flags and output buffers.

`src/auth.ts` builds fresh options and hooks per call. It retains native
`AuthConfigError`, HTTP parsing, URL normalization and trusted-origin
matching, CHS validation and hardening, Drizzle, Better Auth, mail and logs.
`signupEnabled` in `src/auth-config.ts` remains the source of signup eligibility.
The factory ABI receives no cookies, credentials, user data or origins.

Against `e079b2d0`, 3,289 Bun comparisons matched, covering configuration
and getter failures, option order, callback effects, cookies and origins.
Drizzle, Better Auth, mail and logs were mocked; CHS validation ran locally.
Median µs/call over 11 alternating warm batches of 10,000 (original → port):
factory 2.673 → 4.312, cookie detection 0.132 → 0.125. These measurements
exclude real provider setup and I/O. Zero-import Wasm: 18,298,615 bytes,
SHA-256 `e4da38ea1cec47375714f6d6dd6d972845b0a2de19d6c25590b2aac984d9cb9f`.

### Vault record migration

`src/vault-records.ts` passes prefix observations, UTF-16 offsets, string
lengths (`-1` for non-strings, capped at one for timestamps), target absence and counts through
`src/blood/api-vault-records.ts`. `blood/backend/vault_records.blood` decides
staleness, legacy identity validity, read eligibility, replay, timestamp
selection, null metadata, reporting and the final guard. The host inserts
the original sample key at the guard's NUL slot. Keys, ciphertext and dates
never enter Wasm.

The host snapshots and filters before starting concurrent reads. Each record
deletes its legacy key only after a successful put or a read of an existing
target (including `null`). A failed delete can therefore replay without
overwriting the target. `Promise.all` retains input order for skips; rejection
does not roll back siblings. Settings' `blockConcurrencyWhile` guards startup.
Only a completed migration reaches telemetry and the fresh guard listing.

### Workspace credential vault

`workspace_credential_vault.blood` receives scalar observations from
`src/blood/api-workspace-credential-vault.ts`. `workspace_credential_target`
checks the UTF-16 namespace length, then requests the team and user matches
in order, owner hash comparison, configured connection lookup and connection
hash. The existing Blood tenancy parser selects the agent or legacy scope.
TypeScript uses the workspace actor pattern and hashes the original JSON
arrays `[namespace, team, user]` and `[url, auth]` without normalization.

`workspace_credential_read` distinguishes unavailable, get-secret, missing
and check-status. The host opens the account vault even after a failed
lookup, logs only after status resolves and returns that same result.
`workspace_credential_remember` checks key length, printable ASCII and a
nonnegative safe verification time before opening a transaction. The host
supplies only the key length and character-class match to this ABI.
`workspace_credential_transaction` requires a vault before reading the stamp.
Equal or newer stamps succeed without writes; otherwise the host awaits the
secret write before storing the stamp. Missing stamps permit promotion at
time zero. Native errors propagate and prevent subsequent effects.

### Shared Worker routes

`worker_routes.blood` drives `src/worker-routes.ts` through `worker_route_step`.
The typed portal passes two UTF-8 slices (operation and observation) and a
scalar (length, presence or comparison result). Settings packs body presence
in bit 0 and a non-nullish method in bit 1. JSON results name the next read,
a forwarding plan, an error or a miss. Unknown operations and invalid UTF-8
return `-2`; `-1` requests a larger output buffer.

The host keeps binding lookups, key stamping, HTTP objects, body serialization
and native exceptions. The token gate requests the existing `bearerAuthorized`
helper only when configured. The route ABI receives only the two booleans.
Alert deletion alone reads the query. Settings omits `body` only for undefined
input, even when serializing a present value produces undefined.

Turn lists and replies fetch directly; a valid detail records before fetch.
Interaction classification and forwarding share the same plan. Forwarding
records before reading the method again, then either fetches directly or
awaits `text()` before posting. Turn IDs and proxy segments use `safeDecode` once.
The host decodes interaction IDs once, removes one leading BOM and applies
`encodeURIComponent` when constructing the target. Proxy segments reject decoded
dots and separators, retain empty strings and stop at the first refusal.

### Vault access

`blood/backend/vault_access.blood` receives only flags. `vault_access_open`
selects vault passthrough or the missing-key 503. `vault_access_failure`
plans a 500, adding `VAULT_UNREADABLE` only for reads. A null message slot
requests the native `Error.message` (including an empty string); other throws
use the fallback. `vault_access_projection` supplies the `keys` and `value`
field names once per isolate through `src/blood/api-vault-access.ts`.

`src/vault-access.ts` keeps construction, storage, workspace and key names,
decrypted values, exceptions and HTTP on the host. It awaits each read once
and serializes inside the same try block, so a serialization failure follows
the corresponding read or construction path.

Against `55840d05`, 392 Bun mock comparisons matched across vault identity,
argument order, sync throws, rejected reads, message getters, JSON edge cases
and injected response failures. Median µs/call over 11 alternating warm batches
(original → port): open 0.021 → 0.141 (50,000 calls/batch); missing 0.232 →
0.420, unreadable 0.469 → 0.811, list 0.356 → 0.532, secret 0.337 → 0.785
(4,000 each). These measure mock calls and response construction without
storage, decryption or network I/O. Zero-import Wasm: 18,301,315 bytes,
SHA-256 `438b86204daa4703f7b360ad103477b77b6f5564a5015884660395c4fcc35f36`.

### Settings credential reads and writes

`credential_read.blood` selects the read path and returns ordered failure
fields, event names, the non-Error fallback and the write refusal message.
`src/blood/api-vault-access.ts` passes only success, exception and detail
flags. Each failure gets fresh fields; the host fills existing slots so a
missing reason remains absent and an empty native message remains present.

`src/credential-read.ts` keeps Settings HTTP, request serialization, status,
keys, values, raw details, exceptions and logging on the host. Literal
`body.value` and `body.error` accesses preserve Bun's null-body diagnostics.
Only a refused read tolerates a rejected JSON parse. Write transport errors
propagate; an HTTP refusal logs before throwing.

Against `a78af357`, 748 Bun mock comparisons matched, including getter order,
own telemetry keys, JSON failures, logger throws and native errors. Median
µs/call across 11 alternating warm batches of 10,000 (original → port):
read 0.194 → 0.352, refused read 0.633 → 1.715, write 0.195 → 0.361,
refused write 1.023 → 2.482. These omit network, storage and log output.
Zero-import Wasm: 18,303,250 bytes, SHA-256
`4f1385a598d6d0f719f5a4da81fc0c94ece89667f17b28238d69f0525125985c`.

### Vault namespace and account seed

`blood/backend/vault.blood` supplies the Settings name grammar, workspace
separator, migration default, onboarding key and refusal messages once per
isolate. The portal imports only the Wasm runtime. Existing tenancy parsing
and validation stay in their original order. The new exports receive flags
only; the host matches Settings names case-insensitively and binds the
original ID spelling. It keeps DO handles, archive fingerprints, master
keys, CHS Vault construction, storage and native exceptions.

`vault_route` selects bound agents before requesting tenancy mode. Exact
onboarding bypasses that read for Settings only. Other unbound Settings
requests need legacy mode; strict mode throws before opening any handle.
Unbound seeds select the shared default agent in strict mode and undefined
in legacy mode. `vault_configured` preserves an empty workspace override
and disables construction for an empty master key.

Against `cb524cde`, 1,706 Bun mock comparisons matched, including throwing
mode getters, default-agent identity, malformed names and key errors. Median
µs/call across 11 alternating warm batches of 10,000 (original → port,
shared tenancy runtime): bound Settings name 1.255 → 1.122, strict onboarding
seed 1.087 → 1.106, scoped Settings workspace 1.018 → 1.088. No storage or
network I/O. Zero-import Wasm: 18,306,592 bytes, SHA-256
`0639b49138fe55e6c48e7f04b048c7f10c89ab447c374b2f168fa7adcf58202b`.

### Provider channel model

`channel_model_plan` takes structural facts at each effect boundary. The host
reads the Vault key, requests a grant only on approval, checks authority
immediately before sending, and records the original upstream status before
the proxy rewrites it. Only 400, 401, 403, 404, 422 and 429 imply rejection
on a failed reply. A failed authority check supplies 403. Other failed or
unreadable replies leave the outcome unknown.

The host retains the bounded JSON reader, typed projection and finish-reason
enum, measures tool identifiers and checks the escaped secret against the
serialized public result. Blood checks the choice, assistant, tool, usage and
secret facts before reporting. No credentials, identifiers, arguments or
message strings cross this ABI. `channel_model_cost` accepts five binary64
counts and returns -1 on invalid usage. It shares the accounting count check
and preserves Luna's cache-write arithmetic, 272,000-token threshold and
unrounded result. `channel_model_reservation` returns USD 0.266.

Reservation denial returns the ledger status before reading JSON. A successful
hold needs an acknowledged matching ID and a truthy date. Charged settlement
requires a usage acknowledgement before release; uncharged settlement goes
straight to release. The host keeps the ledger bodies, native JSON exceptions
and transport failures.

Against `2089ba24`, 363 synthetic Bun inference and 195 ledger comparisons matched.
Median
µs per mocked call across 11 alternating warm batches of 200: original 411.87,
Blood 413.92. No live provider or storage calls. Zero-import Wasm: 18,340,831
bytes, SHA-256 `4d27f1c80de5de5a3bd709026e73ae27508a13fb711af9238b54fa6443fe8375`.

### Authentication development origins

`auth_local_origin` gates the HTTP development exception on the canonical
hostname. The host retains WHATWG URL parsing, JS whitespace handling,
explicit origin order and CHS strict validation. No raw URL, credentials,
path or query cross the ABI.

Against `3dcd1133`, 3,377 mock configurations matched on the local flag,
environment reads, returned origins and exceptions. Seven warmed rounds of
10,000 localhost checks in isolation measured 0.11 → 0.30 µs per call.

### Shared CHS text routines

[CHS PR #371](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/371) contains the upstream implementation and tests at `35e7b00`.

[CHS encoding](../blood/vendor/encoding/README.md) owns UTF-16 length,
whole-scalar prefixes, ECMAScript whitespace, trimming and URI component
encoding. The Blood workspace links these into Aboiteau's single module.
Slack and automation now use the same prefix routine as CHS email scanning,
DNS TXT selection and corpus excerpts. Review evidence and form truncation
retain lossy UTF-16 slicing where a split pair must become U+FFFD.

The isolated zero-import Wasm probe matched JS on 1,112,064 scalar
whitespace tests, 7,739 prefix boundaries, 1,005 lengths, and 2,522
trim and URI component results. The upstream regression suite covers BOM,
NEXT LINE, combining marks and astral characters at the limit.

### Archive master keys stay on the host

The archive portal assigns a temporary numeric string to each distinct
master. Only these identifiers and empty slots cross the Wasm boundary.
The host trims retained entries and preserves active-key whitespace. Blood
orders the identifiers, drops duplicates and refuses an empty ring. This
keeps master values out of both reusable buffers.

The previous implementation left synthetic keys in linear memory after
return. The regression test now checks both portal methods. Against
`f9768ce2`, 18,522 synthetic comparisons matched, including unpaired
surrogates, commas, empty entries and Unicode whitespace. Seven rounds of
10,000 two-key plans measured a median 5.48 → 4.95 µs per call under load.

### Stow workspace identity and readiness

`blood/backend/stow_workspace.blood` exposes `stow_workspace_id` and
`stow_workspace_endpoint` as UTF-8 byte slices returning booleans through
`src/blood/api-base.ts`. IDs use the shared ASCII word check with an
alphanumeric first byte and a 128-byte limit. Readiness accepts literal
HTTP loopback authorities, including bracketed IPv6, with one to five decimal
port digits (1–65535) and at most one trailing slash. Explicit default ports
and leading zeroes retain their spelling.

`stow-workspace.ts` bounds strings before encoding. It keeps path resolution,
strict equality against the expected identity, ordered property reads,
credential checks, `WorkspaceContractError` and frozen field projection.
Only the ID and endpoint cross the ABI. The host never serializes the input
object or copies region, access key or secret fields into Wasm scratch memory.
The controller image and isolated Stow verifiers load the committed binary
at `/app/blood/backend/aboiteau_backend.wasm` or the equivalent repo-relative
path. `tests/control-preflight.test.ts` stages the controller from Dockerfile
COPY instructions and boots it under Bun with automatic installation disabled.

Against `cc6ec51d`, 2,480 synthetic Bun comparisons matched for results,
field order, frozen state, errors and property access traces. Cases included
all byte values in ID and endpoint positions, length limits, malformed field
types and loopback variants. Median warm time per valid identity/readiness
pair across 11 alternating batches of 10,000: 0.54 µs original, 0.82 µs
with Blood (local microbenchmark, no I/O). Wasm: 18,344,893 bytes, zero
imports, SHA-256 `9a0f5f78b04e1fc8e2839fda83b99b1ecaa33bbd0a7448cdbc61be12b6644978`.

### Browser attachment supervision

`blood/backend/browser_attachment.blood` returns ordered executable,
support-directory, token-file and discovery checks plus MCP command flags.
`src/blood/api-browser-attachment.ts` reads and freezes these plans once.
The controller and plugin use the existing packaged Wasm. The host executes
checks in order, stopping at the first error. Lexical containment precedes
`lstat`; canonical containment follows socket and symlink checks. A remap
requires the exact advertised PID mount and an absent original socket.

Scalar exports select startup, mode and transport, validate ports, permission
bits, PIDs and containment, and decide retry timing. The host retains strict
environment comparisons, JS trimming, last-colon splitting, `Number` coercion,
whitespace detection, JSON parsing, native errors, filesystem and clock calls.
Only numbers and booleans go into Wasm. Paths, addresses, profiles, credential
values, discovery documents and environment objects stay on the host. The
plugin command skips enablement and mode checks as before.

Against `b8669f58`, 9,579 synthetic Bun comparisons matched results, frozen
state, errors and property/filesystem traces. Eight mocked retry scenarios
also matched, including NaN and infinite deadlines. Median warm time per
mocked TCP configuration and discovery pair across 11 alternating batches
of 10,000: 4.14 µs original, 7.09 µs with Blood. No live browser connections.
Zero-import Wasm: 18,346,838 bytes, SHA-256
`503ab10236db7032d78f1289953a71ea8f8e2b887c8c1546de6e36490ddac849`.

### Stow Blood compatibility on macOS arm64

The local `stow-blood` executable (SHA-256
`a1095b3c259599c622862c976781166c0f7f66d8afeeeda37211ab67beebdcf2`)
passed Aboiteau's workspace and signed import checks at `b8669f58`.
The Stow checkout was at `5738bfb9` ([PR #208](https://github.com/chester-hill-solutions/stow-s3/pull/208)).
The executable was already present; the digest identifies the binary tested.

One empty-directory prepare and two `workspace serve --ready-fd 3`
starts used the same workspace and registry. The Aboiteau parsers accepted
both readiness records. The second start issued a different secret. The
signed import adapter read the same revision, executable mode and four
binary bytes after restart. Retrying the same candidate returned `committed`;
creating a competing root returned `conflict` and left the head unchanged.
Both servers exited with status 0 after SIGTERM.

This local process test covers neither Linux image architecture nor cold
restore from R2. The Dockerfile retains the published Stow 0.4.4 pins.

The frozen native-storage matrix uses a different, older image and runs a
single JS argument. Its build substitutes only the two v1 field validators
inside the Stow parser. The build rejects extra assets; qualification tests
compare the frozen predicates with the live Blood exports. This preserves
the historical image and avoids embedding a full Wasm binary in argv.

### Provider channel keys

`src/provider-channel/keys.ts` calls `provider_keys_modes` and `provider_keys_plan`
through `src/blood/api-provider-keys.ts`. The plan checks management headers and
method before the owner lookup, then checks snapshot eligibility before selecting
a credential. The store prunes replaced owners and expired keys before routing
checks or management. A mutation checks shape and bounds, revision (and revoke
target), capability, model availability and capacity in that order.

The host owns Zod shape, UUID and Unicode checks, bearer and credential syntax,
owner and constant-time hash comparisons, alias construction, randomness, clocks,
storage, and HTTP serialization. Only facts such as lengths, counts, timestamps,
mode and equality flags enter Blood. The access plan runs before reading the
admission clock. Older windows reset, future windows remain intact, and replays
succeed without a write even at capacity. Only new admissions persist. Provider
errors use the existing `providerError` envelope; management errors stay private.

### Browser environment projection

The attachment portal chooses disabled, OpenCode or container scope, decides
when the tunnel needs the default bridge path and gates plugin activation.
`src/browser-mcp.ts` retains the exported name tuples, ordered reads and
local value copies. No token, path or hostname enters Wasm.

An isolated Wasm comparison exercised all 4,096 field-presence combinations
for three functions. All 12,288 results and read traces matched. Seven
50,000-call rounds measured median container projection at 0.17 → 0.19 µs.

### Browser host

`src/browser-host.ts` reads the `browser_host_launch` defaults, container name
prefix, ordered identity flags and Docker templates once. The host substitutes
slots in a single pass, preserving literal braces and dollar signs. Stop and
status calls append the supplied container name to fresh argument arrays.

`browser_host_error` checks one field at a time so a refusal precedes the next
getter, path operation or URL parse. The numeric argument carries an integer,
a UTF-16 length or the presence of extra URL components. The flag carries the
corresponding host fact (integer, path check, user agent check or absence of
credentials). The existing `printable` export runs after the length check.
Only the protocol and flags cross for URLs. The host normalizes origins, echoes
the original origin on refusal and retains the original proxy on success.
Proxy errors omit its value. Node path operations, native exceptions, shallow
freezing, Docker execution and discovery stay on the host.

### Tenancy administration

`src/tenancy-admin.ts` asks `tenancy_admin_step` for the route scope before
authorization. Only authorized calls with a database proceed to detail routing.
The literal browser grant precedes tenant decoding. Channel routes check path
shape and method before validating the decoded agent ID. Budget writes check
membership and Settings availability before consuming the body.

`src/blood/api-tenancy-admin.ts` exposes the staged decisions and caches
`tenancy_admin_layout`: ordered public columns, optional-field omission,
agent replay comparisons and error responses. The host applies these plans
to original values, preserving null Slack teams, UTF-16 strings and numeric
precision. Slack IDs reuse the tenant alphabet. Tenant creation also checks
the existing default-agent derivation. Secret validation sends only allowlist
membership and UTF-16 length. Passwords, bearer and reset tokens, vault values,
raw bodies, SQL, Settings calls, Better Auth, clocks, logs and exception handling
stay on the host.

### Browser tunnel supervision

`blood/backend/browser_tunnel.blood` selects the environment action, validates
the DNS name, port and credential facts, and supplies command defaults and
ordered effects through `src/blood/api-browser-tunnel.ts`. DNS labels share
the Internet policy predicate. Tunnel suffixes must be alphabetic and at
least two letters; internal suffixes are allowed. The command keeps the
original case. Only the hostname, flags and counts enter Wasm. The host
measures UTF-8 token bytes and UTF-16 Access lengths and scans for C0 and
DEL locally. Calling the shared `printable` export would copy credentials
into Wasm memory.

The host writes the token, chmods it to `0600`, then spawns before reading
the clock. The attachment retry predicate checks the deadline before each
probe, preserving unordered comparisons. A failed probe waits the full
100 ms. Timeout kills before throwing. A rejected probe propagates directly.
Files, sockets, child handles, native exceptions and all credentials stay
on the host. The existing controller image includes the portal and Wasm.

Against `750525df`, 2,918 synthetic spec/environment comparisons and 32
mocked lifecycle traces matched, including probe and kill exceptions.
Median warm spec time with paired Access credentials across 11 alternating
batches of 10,000 was 0.31 µs for both versions (Bun, no I/O). No live
tunnels. Zero-import Wasm: 18,349,543 bytes, SHA-256
`dcaca153ee9fe4ef3cd8c1875d00d177b52c1347daef7058d15ea9e06c21d863`.

### Provider channel jobs

`channel_jobs.blood` returns ordered effects through `channel_job_plan` and
`src/blood/api-channel-jobs.ts`. Inputs are lifecycle tags, elapsed time and
predicates such as grant ownership, digest conflict and report presence.
`src/provider-channel/jobs.ts` retains the objects behind those predicates:
credentials, hashes, prompts, upstream bodies, results, charges and holds.
It runs the effects, reads clocks, constructs responses, handles native
exceptions and writes each job and its alarm in one storage transaction.

The watchdog precedes advancement. Agent replay uses the original execution
identity and retains input until turn acceptance. A model dispatch first
persists the hold and drops the input. A reported charge or rejection is
checkpointed before settlement, which precedes the final cancellation read.
Recovery can settle that checkpoint without dispatching again. Unconfirmed
usage retains the reservation. Cleanup arms a bounded retry before attempting
to delete the workspace.

Against `0b270b82`, 1,012 synthetic command and alarm traces matched, including
ordered mock calls, persisted fields, replies, exceptions, transaction rollback,
revocation, cancellation and settlement failures. Median warm Bun times in µs
(original → port, nine alternating batches of 500 after warmup) were 9.56 →
14.03 for a stored GET, 20.11 → 37.31 for a pending agent poll, and 39.12 →
75.41 for a reported model run. These include mock tracing and cloning, with
no live I/O. Zero-import Wasm: 18,413,210 bytes, SHA-256
`b1b0891b9910f9fa00a2b95453af4b2b472d6b12bdaaf035aaef52625dceabaf`.

### Provider channel broker

`provider_broker.blood` supplies ordered guards, proof expiry and admission
effects through `src/blood/api-provider-broker.ts`. The portal reads the plan
once. Host callbacks evaluate only the requested predicates, stopping at the
first refusal. The broker exports take only creation time, activity and
cancellation flags, the call count and the consume flag. The typed portal
converts all three named booleans to `i32` (0 or 1). Keys, identifiers,
proofs, grant and settings objects, clocks and I/O stay with the host.

`src/provider-channel/broker.ts` matches the named job before revalidating
the grant, then reads settings and checks the revision. Only then does it
reread the job alongside cancellation and the independent counter. Both
probes and consuming requests stop at eight calls. Consumption persists the
increment before returning the original proof; storage failures propagate.

Against `3a2422f3`, 600 synthetic cases matched across all four APIs, including
mock call order, replies, thrown errors and writes. Median warm Bun times in
µs (original → port, 29 alternating batches of 500 after three warmups) were
0.51 → 0.59 for eligibility, 3.23 → 3.38 for issuance, 5.48 → 5.53 for access
and 10.16 → 10.97 for consuming admission. These include mock tracing with
no live I/O. Zero-import Wasm: 18,418,389 bytes, SHA-256
`47459cd1befb59af4ffd06e2e83a40aaa9f3986e32b9bc5a9a1b67c75883f124`.

Making the admission flags explicit `i32` values produced byte-identical Wasm
to `0b968fe7` and matched all 128 scalar comparisons. A repeat against
`3a2422f3` matched 216 mock admission traces, with median consuming admission
times of 8.88 → 9.61 µs using the same batch sizes.

### Provider channel routes and errors

Blood selects the endpoint family and retained action, validates JSON media
and response IDs, classifies errors and pending states, and supplies limits,
poll intervals and refusal bodies. TypeScript retains the public route
regexp, ordered grant and response reads, request streams, private values,
clock, hashing, Settings requests, polling and serialization.

An isolated Bun harness compared 3,928 cases against `e3d4e8db`, including
ingress statuses, MIME suffixes and synthetic retained requests with
recorded Settings calls. All matched. Mock model-list calls took 0.60 →
0.80 µs median across seven rounds of 2,000, excluding real authentication.

Private key classification reuses the image and conversation Internet plans.
The broker suffix check and retained routes share one lowercase digest check.
All 4,728 synthetic key mutations and edge cases matched, including malformed
private keys that must remain isolated. Median identity lookup fell from
4.06 to 3.32 µs (seven rounds of 2,000 calls).

### Broker egress

`provider_broker_plan` includes the ordered request and completion effects
read once by `src/blood/api-provider-broker.ts`. A probe supplies the scope
for authorization. A native response from authorization or normalization
ends the sequence unchanged. Only a normalized request with upstream input
consumes an admission, generates an ID and reserves a hold. The sole new
runtime argument to Blood is a numeric reservation refusal: exactly 429
stays 429, all others become 503.

`model_settlement` shares the channel job's usage policy. The inline broker
retains the hold on unknown usage and returns 502, releases it before 502
on rejection, and settles the reported charge before creating the chat
reply. Exceptions stop execution with an empty 403, without retry or
compensating settlement. The Worker owns credentials, hashes, request and
reply contents, IDs, time, holds, storage, native exceptions and I/O.

Against `2400c44d`, 108 synthetic Bun cases matched response status, body,
pass-through identity and ordered mock arguments across both stream modes,
three inference outcomes, refusals and injected exceptions. Median warm
times in µs (original → port, 29 alternating batches of 500 after three
warmups, including tracing, no live I/O): reported 0.83 → 1.69, unknown
0.54 → 1.29, rejected 0.53 → 1.42. Zero-import Wasm: 18,423,544 bytes,
SHA-256 `cdc1ce5ac5901cd045e04dd499aadc5a74ef1ba1703cf3f2be420bc135a927a3`.

### Provider agent

`provider_agent_plan` supplies the isolated conversation prefix, dispatch
paths, delivery settings, deadlines, errors and ordered reply checks to
`src/blood/api-provider-agent.ts`. Admission reuses
`valid_workspace_access_turn_id`: `turn_` plus 36 lowercase hex digits or
dashes in any arrangement takes precedence over retry, then the original
status passes through. Only cancellation accepts a 409 as confirmation.

Observation checks identity and unknown outcome before approval, then
terminal states. Running turns alone read questions; an unscoped or matching
question requests input. Only completion without a truthy settlement reads
the transfer source. The host parses it and checks identity and size before
hashing. Blood receives bounded admission IDs, state and attention tags,
flags and HTTP status. Routing handles, raw bodies, hashes, credentials,
storage and I/O stay on the host.

Against `34136290`, 793 synthetic Bun cases matched results, errors and
ordered mock traces (target, URL, method, body, deadline, conversation
header and JSON reads). Median warm µs (original → port, 29 alternating
batches of 500 after three warmups, mocked timeouts and I/O): start
2.16 → 2.34, running with question 2.48 → 2.60, completed with digest
15.67 → 10.72, cancel conflict 2.06 → 2.16, delete 2.05 → 1.96.
Zero-import Wasm: 18,431,263 bytes, SHA-256
`f9904b669883f53ac6315bc6492169e0018345be4de120fa2d8434d9ce164db2`.

### MCP connector

`src/blood/api-mcp.ts` calls the zero-import `mcp_plan` export for the
opt-in gate, token source, authentication outcome, eight tool routes,
ordered answer fields, polling and result projection. An empty dedicated
token yields 503 even when the API token is usable. The host reads the
authorization header only after configuration succeeds. Blood receives
presence and equality flags; both secrets and the header stay in the host.

Polling uses `wait_can_return_value` before asking for a clock reading.
A ready turn wins at the deadline. Missing JSON stays raw during polling;
other successful calls default to `{ ok: true }` only for undefined.
The preview route reuses `AM_REVIEW_PREVIEW_PATH`. TypeScript retains
the SDK schemas and lazy handler, URL and ID encoding, original payloads,
JSON serialization, timers and Durable Object calls. Submission links
use the existing Work URL helper after SDK envelope validation.

`tests/mcp-policy.test.ts` compares synthetic gate outcomes and read order,
route and field layouts, and polling against the existing turn predicate.

### Credential broker operations

[CHS PR #394](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/394)
provides the method and pathname matcher. The offline package pins `f040975`
with no source changes. Wildcards span directories and cannot reuse bytes
consumed by earlier literals. Only the serialized pathname reaches the
matcher. Query strings, authorization values, bodies and vault data stay
in TypeScript. The host retains URL parsing, ordered property reads, secret
lookup, header construction, streams, timers, CHS redaction and audit IO.
Aboiteau supplies its own limits, OAuth2 refusal before operation lookup,
redirect checks, error tuples and request guards through Blood.

The isolated Wasm matcher agreed with the original TypeScript on 165,165
path/pattern pairs. All 3,481 mocked calls matched `9367e950` on outcomes,
audit fields excluding times, credential reads and fetch arguments. Median
successful calls took 11.03 → 22.27 µs in eleven batches of 500 with synthetic
credentials and local responses. Alternating implementations over 21 measured
batches of 500 after three warmups reduced the effect of load variation:
GET 6.72 → 8.21 µs, POST 6.20 → 7.99 µs, refusal 2.44 → 3.05 µs. A separate
host method shortcut slowed POST in a three-way comparison and was discarded.
The Settings adapter uses the same policy
for request sizes, refusal responses and history limits. All 261 synthetic
audit-storage traces matched, including fractional and NaN limits.

### Branch MCP

`branch_mcp_target` checks slot membership before inclusive expiry. The
host finds the first matching target and reads the clock only for a match.
`branch_mcp_check` gates receipt reads, binding checks, admission and
exact-turn operations. Only admission gives HTTP 409 a distinct refusal.
The host cancels the message body before checking admission and schedules
the settings update only after success. `list_branches` retains its original
scope-only projection.

`src/blood/api-branch-mcp.ts` caches the static protocol values from
`branch_mcp_plan`. Its decision calls pass timestamps, stage numbers,
booleans and HTTP status. SDK schemas, grant resolution, repository
parsing and comparison, Work links and I/O stay with their existing
helpers. The new calls receive no credentials, keys, orders, turn IDs,
receipts or replies.

Against `fbc5550e`, 780 synthetic Bun cases matched tool results and
ordered mock traces across all five handlers, including missing slots,
expiry boundaries, changed bindings, JSON failures and HTTP errors.
Median warm µs per handler (original → port, mocked I/O, 21 alternating
batches of 500 after three warmups): status 0.96 → 1.28, start 1.48 →
1.96, read 1.17 → 1.53, cancel 1.22 → 1.62, admission conflict 1.05 →
1.43. Zero-import Wasm: 18,435,240 bytes, SHA-256
`d2893877f0502867d758c647f98a57416cb2b403b32e3e1c617d4217c907eb35`.

### Repository broker

The existing `provider_broker_plan` export now includes the repository
guard order, image suffix pattern, startup isolation flag, label, lifetime
and proof version. The typed provider broker portal caches the plan.
Host callbacks stop on the first failed predicate, including before label
reads, clock reads and receipt comparison. The image pattern checks only
the suffix; the runtime upgrade validator imposes additional prefix rules.

The host keeps native exceptions, parallel verification, grant creation,
storage transactions, interception, inference and settlement. No session,
image, receipt, proof, credential or model payload crosses into Blood.
The broker shares the provider refusal mapping and completion plan.
Unknown outcomes leave the hold untouched. Reported calls settle before
the final authority check and serialization.

Against `78cf3f86`, 642 synthetic Bun cases matched results, errors and
ordered mock traces across the three exports, including injected getter
and I/O failures, expiry equality, malformed labels and uncertain calls.
Warm median µs per successful call (original → port, mocked I/O, three
warmups then 21 alternating batches of 1,000): prepare 0.47 → 0.61,
confirm 0.61 → 1.12, request 1.69 → 2.16. Zero-import Wasm: 18,437,952
bytes, SHA-256
`e733421c9b3a5d25f4fde498d5e32e520d6d38a56c5c9a1ebe087ee86bcdf05c`.

### Webhook credentials and shared identifiers

The review webhook and automation portals project bounded master byte counts,
signature shape and credential presence. TypeScript restores host-only reply
fields, including the old scalar decoding of isolated UTF-16 surrogates.
Runtime header assembly appends the original token on the host after Blood
selects the authorization scheme. Control comparisons still use Blood's
direct byte-slice functions. The host clears both slices in a finally block.
This clears the reusable Wasm input, with no guarantee of erasing JS strings.
The webhook and control memory regressions both failed before the changes.

Synthetic comparisons matched across 4,323 review webhook checks (including
memory checks), 6,772 automation outcomes, 4,698 conversation token cases and
5,760 control comparisons. Median warm control authorization was 0.173 →
0.197 µs and runtime header assembly 1.00 → 0.77 µs (eleven batches of
5,000 and 2,000 respectively).

Ticket ingress shares review MIME, signature shape, read deadline and
forwarding decisions. The ticket HMAC domain and 2 MiB cap are distinct.
The host signs and verifies original bytes. Browser conversation names now
share the 128-byte Stow workspace grammar; image references retain their
own punctuation and length rules. All 3,096 browser boundary cases matched.
Workspace turn suffixes, broker executions and native collectors share the
same 36-byte lowercase hex and dash predicate without UUID grouping.

All 1,024 ticket comparisons matched, including synthetic signed forwards
and failure ordering. Missing-signature rejection measured 0.71 → 0.64 µs
(13 batches of 500). Review request planning measured 3.27 → 3.49 µs
(13 batches of 1,000).

Verification and reset emails use Blood templates with an empty token slot.
The host inserts the encoded token in the final link and escapes apostrophes
in HTML. A synthetic memory regression failed before the change and passed
afterward. All 1,728 template and link comparisons matched; median verification
rendering was 6.04 → 5.28 µs (11 batches of 1,000).

### Runtime quiescence

`runtime_quiescence` checks scalar evidence after each ordered native read.
The host reads the generation, waits for idle, then reads session, context,
inbox, permissions, forms and each form detail before rechecking generation.
An invalid record stops the scan. Abort takes precedence over known evidence
errors, and unexpected failures receive a generic message.

`runtime_quiescence_timeout` uses a direct f64 argument to preserve positive
fractions and the original handling of NaN and infinities. The host uses the
returned duration for one shared abort timer. A zero result is invalid.

Blood returns a fresh `QuiescenceOut` with ordered slots and the four proof
flags. The host fills the slots with the original strings and context digest,
then uses the existing operator proof canonicalizer and Web Crypto hash.
The new portal receives no IDs, generations, context, reasoning, permission
records or form contents. Canonical context serialization stays host-side.

### Device grant and provider credential custody (2026-12-25)

`device-credentials.ts` takes a detached host JSON snapshot, preserving omitted
fields, non-finite markers, key order and lone-surrogate replacement. Renewal
and commit share per-call array indices. Blood selects the first matching
entry and evaluates expiry and device facts. The host restores that entry,
fills the JSON request's `refresh_token` field and merges rotated values
using Blood's expiry. Token validation uses nonempty string stand-ins;
organization comparisons use temporary string IDs. Catalogue matching sees
only credential and integration IDs from each credential. No recursive
field-name substitution touches ordinary metadata.

At `cedb3212` all nine synthetic memory scans failed. After projection all
nine passed, including invalid-token and key-commit paths. Run
`bun test tests/device-credentials.test.ts` for the scans and raw ABI
differential. Only use synthetic inputs: the differential and benchmark
deliberately exercise the old raw calls. These tests cover the specified
wrappers; they provide no guarantee of JavaScript heap erasure or protection
for unrelated callers, catalogue data, IDs, labels or issuer strings.

`bun bench/device-credentials.ts` on Bun 1.4.4, median of five 500-call
batches after 100 warmups, microseconds per call (raw → projected):

| Token bytes each | Renew | Apply | Token | Commit | Catalogue |
| --- | --- | --- | --- | --- | --- |
| 64 | 9.83 → 9.12 | 7.56 → 5.07 | 2.06 → 2.46 | 6.11 → 7.13 | 8.46 → 7.95 |
| 4096 | 22.84 → 17.61 | 27.20 → 18.40 | 13.14 → 9.28 | 18.62 → 14.09 | 17.54 → 15.52 |

### Provider egress (2026-12-25)

`provider_egress.blood` supplies fixed proxy configuration, grant admission,
strict expiry, request and response guards, byte limits and exact error replies.
`src/blood/api-provider-egress.ts` calls the zero-import module directly.
A scalar guard returns zero to continue or a reply code to stop. The adapter
checks scope fields in order before the envelope and again after reading and
validating the body. Declared overflow cancels the body; streamed overflow and
read failures cancel the reader before releasing its lock. On success the
content-type read precedes the 204/205 checks. On failure cancellation precedes
the final status read that distinguishes 429 from 502.

The host owns URL parsing, random bytes, Web Crypto through `sha256Hex`, constant-time
digest comparison, credential syntax, UTF-8 decoding, JSON parsing and transport.
Only numeric observations and booleans enter the new exports. The separate
review webhook MIME validator receives a bounded media type without parameters.
Tokens, digests, URL credentials, provider keys and raw payloads stay in the host.

A local comparison against `4cf24af6` matched 67 synthetic cases covering grant
errors, request and scope getters, MIME, limits, payloads, upstream reads and
cancellation. Bun 1.4.4, median of five 500-request batches after 100 warmups,
with synthetic streams and stubbed fetch: GET rejection 2.53 → 3.06 µs;
successful POST 31.71 → 11.45 µs. These timings include the host hashing change
and exclude network latency.

### Repository broker authority

`repository_broker.blood` extends the cached provider broker plan with
ordered eligibility, target, checkout, settings, credential and decision
checks, the turn pattern, refusal text and three-call limit. The typed
portal runs lazy host predicates. Binding, owner and settings reads still
start together; both settings fetches and both JSON reads remain paired.
The host checks the provider key before the turn ID and hashes the ordered
identity only after objective approval. Private values stay with the host.

`repository_requested_usd` multiplies the channel reservation by the call
limit. `repository_budget_exceeded` takes four f64 scalars and checks
`(spent + reserved) + requested * slots` with the objective tolerance.
Daily headroom retains its positive-limit guard and lazy usage read.

Against `0380a1e4`, 108 synthetic Bun cases matched results, errors and
ordered mock traces, including injected failures. Another 8,568 numeric
comparisons matched the original envelope across sibling counts, rounding
boundaries and nonfinite values. Warm median time per successful mock
authorization rose from 1.78 to 4.69 µs (four warmups, 21 alternating
batches of 1,000, no external I/O). Zero-import Wasm: 18,440,856 bytes,
SHA-256 `66bef87bdfb2aeee10e4b73dff460fbef4326c57a3946c7f86e60748723f7c92`.

### Controller startup and upstream status

The staged controller fixture failed all seven preflight cases after the proxy
adapter began loading Worker authentication through its constants import.
Reading the same constants from the Blood portal restores the controller's
dependency boundary. All 12 preflight and proxy configuration tests passed.

Both CHS pull requests ([#371](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/371)
and [#394](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/394))
were open with eight successful checks each. Stow [#208](https://github.com/chester-hill-solutions/stow-s3/pull/208)
merged as `e64f7b83`. The only changed file relative to the checkout used for
the local probes was a concurrency test. The latest stable release was still
`v0.4.4`; `0.5.0-rc.3` offered Darwin ARM64 only. Linux qualification remains
open, and both image pins are unchanged.

### Credential isolation in request plans

The GitHub review source, workflow runs, report, agent tools, Slack alerts
and check notification adapters replace a nonempty string token with a
single character. They restore it in the authorization header on the host.
The snapshot covers the designated slot only. Nested body fields named
`token` retain their original meaning. Review response parsing projects
the request lazily so that the response is serialized first and only once.

Transfer routing receives a capped UTF-16 length surrogate. Repository
import validation receives a bounded length surrogate or a line break,
and request assembly restores the peer token after a successful binding
check. Five synthetic retention tests failed before these changes;
they now pass. These checks cover the specified slots in Wasm memory,
without making guarantees about JS heap erasure or other request data.

All 4,512 differential cases matched. Repository request planning for
GitHub reviews measured 4.42 → 4.94 µs (11 batches of 1,000). The initial
approach copied the entire response and increased 1 MB parsing from
0.81 to 1.51 ms. Lazy projection measured 0.85 → 0.95 ms in a separate
19-call comparison.

### Provider configuration and operator GitHub onboarding

The controller reads its provider metadata, limits and errors directly from
the egress portal. The model reuses the workspace name alphabet with a
64-byte cap. The host supplies prefix, hexadecimal and length facts for the
scoped key. GitHub onboarding uses scalar stages for the method, token
alphabet and length, verification and vault acknowledgement. The host
trims the credential, supplies request headers, cancels the verification
response and writes token, login and timestamp in order. The CHS credential
catalog describes GitHub credentials; the operator route has its own
acceptance rules and Settings writes.

All 2,391 proxy comparisons and 1,536 mocked onboarding traces matched.
Proxy configuration measured 0.14 → 0.28 µs (13 batches of 10,000);
successful mocked onboarding measured 2.56 → 2.54 µs (11 batches of 500).
Both synthetic token probes found no matching credential in Wasm memory.

### Objective plan

`blood/backend/objective_plan.blood` validates the strict manifest, projects
fields in `objective-plan-v1` order and calls `branch_targets_value` for
contract then consumer. Invalid plans precede repository errors, canonical
repository comparison and missing-target errors. Goal and detail limits come
from `work_order.blood`. After JavaScript whitespace trimming, Zod 4.6.7
counts Unicode code points for `.max()` (including one per lone surrogate).

`src/blood/api-objective-plan.ts` snapshots properties without calling
`toJSON`. The zero-import `objective_plan` export receives JSON with `true`
reserved for explicit `undefined`; actual booleans become invalid `null`
inputs. It returns an error string or the ordered input and two targets.
The portal restores explicit undefined properties and original UTF-16 units
before `src/objective-plan.ts` uses `JSON.stringify`, CHS `hashOpaqueToken`
and the existing queued `turnDigest`. Absent fields remain absent.

Against f4539d3c, 671 local comparisons matched on errors, deep equality
and serialized order on the feature branch. Its CHS auth import brought
Node-only crypto into the browser receipt page. Integration restored the
original Web Crypto calls and concurrent turn hashing. With this correction,
Bun 1.4.4 measured fixture preparation at 86.49 → 80.88 µs and blank goal
rejection at 5.10 → 6.31 µs (median of five 500-call batches after 100
warmups, including hashing and the Wasm boundary).

### Request and response body limits

The request body portal shares a strict byte ceiling between declared
lengths and stream chunks. An invalid numeric header does not bypass the
actual size check. Blood selects the public JSON result and error strings
from status and type facts. Payloads stay on the host, which also owns
UTF-8 decoding, JSON parsing, the abort deadline and stream cancellation.
The CHS HTTP schema parser accepts a body and validates its contents.
These adapters must preserve the original JS value and native errors
while enforcing a byte cap before parsing.

All 1,320 mocked comparisons matched, including non-finite limits, missing
bodies, lone surrogates, malformed JSON and contradictory headers.
A synthetic credential in a JSON object was absent from shared memory.
Median object parsing was 7.14 → 7.00 µs and response reading was
4.09 → 4.05 µs (13 alternating batches of 250). The build had zero
imports. Blood check and lint, 1,653 native tests, 13 Bun tests, 27 Workers
tests, typecheck and quality passed.

### Live objective spending checks

The live authority portal sends the daily cap, admitted and requested
amounts, date equality and reconciliation status to Blood. A zero-cost
recovery skips both Settings calls. A paid request checks the daily cap
with the existing objective budget tolerance. Missing usage, a stale
date or unreconciled history blocks paid work even when the cap is zero.
An earlier denial keeps its reason and fingerprint. This advisory check
does not replace the atomic reservation at admission.

The host reads pinned starts, authenticates the branch, looks up the
owner and delegation, and performs both Settings reads. The previous
Zod checks and the new gates matched in 15,100 comparisons. Median local
validation was 0.37 → 0.19 µs (13 alternating batches of 5,000, excluding
Settings I/O). The zero-import build passed 1,654 Blood tests, 40 Bun
tests, seven Workers tests, typecheck and quality with no baseline growth.

### Objective integration

`review_objective_integration` in `blood/backend/objective_integration.blood`
validates nonzero Git IDs and lowercase SHA-256 digests with the repository
and branch validators. It checks the full history (one to four observations,
up to sixteen findings each) before checker drift, then compares the newest
candidate. Each check yields ordered consumer and integration receipts for
`assess_objective_evidence_value`. Only accepted checks without findings
replace earlier contradictions on unchanged bytes.

`src/blood/api-objective-integration.ts` keeps Zod's ordered reads of known
properties, including inherited fields, and parses checks even after a bad
candidate. Getter exceptions propagate. The JSON input is `null` for malformed
shapes or `{current, checks}` with each check projected to `{candidate,
consumerInputSHA256, accepted, findings}`. Only the finding count crosses
the boundary. A fifth check signals overflow. Early decisions omit `cause`;
assessed results own it even when null. A missing integration output returns
the error string `objective_missing_integration`, thrown by the portal.

Against a9684c74, 1,138 local comparisons matched on deep equality and JSON
order, including malformed values and all four-check combinations of five
receipt variants. Bun 1.4.4 median µs/call over five 500-call batches after
100 warmups, including the Wasm boundary: one pass 38.99 → 7.15; four
alternating contradictory and failed checks 64.74 → 17.52; empty history
5.35 → 2.01.

### Objective claim and recovery

Blood checks both stored claims before selecting the next action. The host
authorizes and reads inside each transaction, submits only after committing
an uncertain claim, and rechecks authorization and claim identity after a
branch lookup. Cancellation blocks submissions and review while preserving
recovery. The host reconstructs the nested Zod error for malformed receipts.

All 1,246 comparisons against the previous implementation matched, including
transaction traces, changed claims and conflicting receipts. Median time
over 11 alternating batches of 500 mocked calls increased from 4.38 to
7.82 µs for queueing and 1.93 to 6.76 µs for review. Checking the field
count alongside required fields reduced the first implementation's overhead.
Verification passed 1,658 Blood tests, 101 objective Bun tests, five Workers
tests, typecheck and the quality gates without baseline growth.

### Harness feedback configuration

`blood/backend/harness_feedback_config.blood` checks repository slug syntax
before the workspace selection parser, classifies work and reporter keys,
matches comma-separated reporters with JavaScript trimming, and decides
verification, tool and supervisor eligibility, missing names and opt-in reason.
`src/blood/wasm-feedback-config.ts` declares the dedicated ABI.

`src/harness-feedback-config.ts` reads individual bindings in order, including
repeat reads for unavailable preflight and all five collision peers after a
valid token shape. Only length, alphabet validity, collision and presence flags
describe credentials to Blood. The host keeps credential values, WHATWG URL
parsing (passing HTTPS and canonical-root flags), malformed binding coercion
and exceptions, and assembly of the returned objects and startup environment.
Supervisor reporting can work without an origin.

Against 783041d6, 22,176 local comparisons across all six exports matched
return values, field access order and thrown error names/messages. Bun 1.4.4
median µs/call over five 3,000-call batches after one warmup batch, including
Wasm: enabled runtime 3.20 → 3.76, unlisted preflight 6.34 → 7.51, valid
report token 0.037 → 0.066.

### Workspace and branch credential lifetime

The branch portal passes a representative alphabet and collision facts.
Workspace status plans use an empty header value and the host restores the
key. Unescaped JSON with an identifier-shaped key uses an unused marker for
echoes, so Blood retains control of normalized field and value redaction.
For ambiguous or escaped JSON and form submission, the host instantiates
the same compiled module with private memory and wipes all pages in a
finally block. This limits Wasm retention; JavaScript strings remain subject
to garbage collection. Submission gates receive only the turn and origin
alongside the hash. Link issuance and rendering restore the capability on
the host.

Nine pre-fix memory regressions now pass. Additional coverage checks grown
memory on refusal and exceptions. All 4,686 comparisons with the original
exports matched. Medians for branch parsing rose from 0.61 to 1.30 µs;
ordinary status redaction measured 4.92 → 4.96 µs (nine alternating
batches of 2,000 and 30 respectively). Private instantiation cost about
2.23 ms per small response locally, so the common status path avoids it.
All 17 control-auth Bun tests and seven workspace access Workers tests passed.

### Harness feedback routes

`harness_feedback_routes.blood` decides method, JSON media type, webhook
dispatch, verification readiness, authorization and event outcomes, replay,
conversation key and working branch, lookup disposition, selection failure
and registration. It shares the GitHub webhook media parser and feedback
work key formatter. `src/blood/wasm-harness-feedback-routes.ts` declares
the ABI. Only length, presence and verification results represent secrets.
The host uses `node:crypto` timing-safe comparison for the full bearer
header because the shared control-auth helper copies tokens into Wasm.

`src/harness-feedback-routes.ts` keeps report authorization before rate
limiting and body reads. It checks signature syntax before reading the
webhook, verifies raw bytes before event filtering and decodes JSON only for
issues. It returns prior responses except 404, cancels that body before
GitHub lookup, cancels successful workspace selection before admission or
deferral, and schedules registration only for successful queue responses.
Payloads, signatures, GitHub credentials and retry details stay in the host.

Against `86f55944`, 220 local fixture comparisons matched status, headers,
body consumption, binding reads, fetch arguments, cancellation and scheduling
order. Bun 1.4.4 median µs/call across five 3,000-call batches after one
warmup batch (reused requests, including Wasm): wrong method 0.49 → 0.49,
missing media type 0.20 → 0.39, disabled report 0.42 → 0.95.

### Public message ingress

Blood now selects browser grant handling, validation errors, replay recording
and forwarding constants. Public messages reject null delivery while the
internal pipeline defaults it to queue. Both share the delivery and key
validators. The host reads HTTP bodies, forwards original fields in order
and records the conversation only after validation.

All 2,520 mocked HTTP traces matched. Scalar inputs reduced the first
implementation's cost. In nine alternating batches of 300 requests, accepted
messages took 11.93 → 16.04 µs and bad users 7.09 → 7.83 µs. The route
passed 33 Workers tests, 26 message Bun tests, 1,664 Blood tests, typecheck
and quality without baseline growth.

### Linux Stow release candidate and upstream status

On December 26, 2026, [Stow RC4](https://github.com/chester-hill-solutions/stow-s3/releases/tag/0.5.0-rc.4)
passed a Linux ARM64 smoke test (glibc 2.41, Bun 1.4.5, unprivileged UID
1001, no external network, disposable tmpfs). The archive matched the
published SHA-256 sums; the executable digest was
`3006bfe8d5a4ee9647242412ef968b1b96fe6419e13fccb39a3f80810bc595fe`.
Aboiteau parsed identity and readiness, verified a signed executable-file
import across restart and secret rotation, accepted a retry and refused a
conflicting root. Both servers exited cleanly. This only qualifies fresh
data on ARM64. Keep 0.4.4 pinned: [Stow #210](https://github.com/chester-hill-solutions/stow-s3/issues/210)
documents incompatible stores and checkpoints.

[CHS #394](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/394)
merged at `4556c85d`; the pinned credential broker sources and license match
that merge. [CHS #371](https://github.com/chester-hill-solutions/chester-hill-solutions/pull/371)
remained open with eight passing checks.

### Harness feedback GitHub issues

`harness_feedback_github.blood` sets issue limits, request headers, deadlines
and formatting constants. It checks the marker digest, repository, link and
label facts, compares live issue identity, classifies writes and receipts,
and selects retry conditions and delays. The dedicated ABI is
`src/blood/wasm-feedback-github.ts`.

`src/harness-feedback-github.ts` keeps Zod parsing and stripping, JS string
comparisons and formatting, Web Crypto, authorization, fetch and bounded
reads. Only the candidate digest, digest bytes and scalar facts cross into
Wasm. Failed responses are cancelled before classification completes.
Transient failures read only Retry-After; reset and clock reads require
an exhausted rate limit. Malformed reset values retain the 60 s fallback.

Against `2211f43d`, 2,283 offline comparisons matched results, exceptions,
request fields, cancellation and header reads. Bun 1.4.4 median µs/call
over five alternating 2,000-call batches after warmup (including Wasm):
valid approval 1.67 → 2.16, mocked 403 lookup 1.74 → 1.99, mocked 403
creation 2.92 → 2.84.

### Auth provider dispatch and public permission replies

The Worker route table distinguishes Slack path segments from email fallback.
Permission forwarding uses the control plane's supported decisions and
500-unit feedback limit. The adapter supplies the original UTF-16 length
and keeps note text off the ABI. The HTTP route validates the request ID
before reading the body and records only accepted requests.

All 405 path and permission comparisons matched. Median validation rose
from 0.035 to 0.254 µs over eleven alternating batches of 5,000. Checks
passed for 1,668 Blood tests, 68 Workers tests, typecheck and quality.

### Repository broker calls

`repository_call_plan` takes only an output buffer. The dedicated typed
portal caches the admission and receipt guards, phase transitions and
ordered recovery rules. It reuses the broker's lazy guard runner and
the authority's call limit. IDs, digests, credentials, holds, charges,
receipts, clocks and storage operations stay in the host.

The transaction appends `reserving` before Settings reserves. Dispatch
and recovery both require that exact last ID and phase: dispatch moves to
`uncertain`, recovery to `settling` for release. Settlement records the
charge before calling Settings and marks `settled` only after success.
Only a cleared hold and matching operator receipt allow `uncertain` to
become `reconciled`. That terminal state still blocks new admissions.

Against `39f2020b`, 896 synthetic Bun cases matched results, errors,
stored state and ordered effects across all five functions, including
injected failures. Deferred reservations also matched both winners of
the dispatch/recovery race. Median µs per successful mock call (original
→ port, four warmups then 21 alternating batches of 1,000): begin 0.90
→ 1.05, settle 1.05 → 1.18, recover with receipt 2.17 → 2.34.
Zero-import Wasm: 18,446,086 bytes, SHA-256
`e670ebefa03ae07a950159a9f009eba87df484211f253cdd6773bdc2a62012ae`.

### Settings operator source inventory (2026-12-26)

`settings_source_key` decodes the JSON tuple after the storage prefix, checks
shape before ownership and applies reconciliation's `bounded_text` only to
local IDs. Its result is empty for malformed keys, `-` for foreign keys or
`+` followed by the local ID. The prefix protects leading BOMs. Potential
unpaired surrogates use JS JSON decoding and quoted owners/sessions for exact
comparison, retaining the original source ID after validation.

The adapter reads `settings_source_plan` once for field order, allowed source
kinds and blockers. Scalar exports use the ledger's `sul_stored_date_text`
and `sul_valid_amount_number` and reconciliation's bounded ID check. Non-number
amounts cross as NaN. All three amount getters run before validation. Reference
presence and value checks read separately, including a third source-kind read
if the first comparison fails. Projection re-reads required fields and tests
each optional field before reading its value again. Original JS values retain
signed zero and lone surrogates. After locale sorting, the existing Settings
positive-usage predicate short-circuits over the projected sources. Storage,
credentials and unrelated metadata remain on the host.

Against the extracted `fd06b4d5` parser, inventory loop and positive check,
7,145 data cases matched by deep equality and serialized order (6,859
owner/ID/target permutations, 13 key syntax cases and 273 field mutations).
Another 385 cases varied the first through fifth read of each of seven fields
across eleven replacements including throws; results, errors and getter traces
matched. `tests/settings-sources.test.ts` pins changing values, unreachable
reads and throws at all 21 positions of a fully populated operator row.
Native tests: `blood test -k settings_sources --engine native` and
`blood test -k settings_usage_ledger --engine native` in `blood/backend`.

Local Bun 1.4.4, 100 distinct IDs per in-memory Map with all references
present, 20 warmups and 100 samples, milliseconds per inventory (median / p95):

| Scope | Original `fd06b4d5` | Staged `204d6978` | Scalar |
| --- | ---: | ---: | ---: |
| Local | 0.073 / 0.123 | 0.968 / 1.188 | 0.089 / 0.117 |
| Foreign | 0.0088 / 0.011 | 0.1135 / 0.124 | 0.032 / 0.038 |

The scalar path removes repeated whole-row JSON encoding and decoding. Both
paths still pay for Wasm key classification. Timings exclude storage and
network I/O.

### Settings current budget and container leases (2026-12-26)

`settings_budget.blood` selects entries using the existing reservation key
parser. The day scan excludes legacy keys before the host reads `reserved`.
The second scan collects only legacy holds. Modern reservations continue that
same running sum, preserving rounding. Scalar `f64` calls reuse the ledger's
finite, nonnegative validation and reservation positive-amount check. The host
reads cost presence, validity and contribution separately and fetches the
budget after all three scans. Blood computes admitted and remaining USD and
returns distinct blockers in lexical order. A negative remaining sentinel
means no limit. Overflow stays on the numeric ABI until response encoding.

`leases.blood` shares expiry and cap checks with `decide_container_lease` and
applies the duration default and bounds. Settings still samples time before
listing leases, awaits each expired deletion in order, then takes the second
timestamp for admission. The host retains request coercion, native errors,
storage, response construction and transactions. Malformed stored costs use
the existing JSON amount helper. Malformed budget and expiry values retain
JS comparison and arithmetic semantics, including mixed BigInt errors.

Differential against the extracted `4cfaafee` methods: 3,696 budget combinations,
484 getter mutation/throw cases, 10,000 seeded nonnegative binary64 bit patterns
and 682 lease cases matched (values, property order, read traces and errors).
`tests/settings-budget.test.ts` covers skipped entries, changing getters,
rounding, overflow, native exceptions, expiry and TTL limits. Native filters:
`settings_budget`, `settings_reservations`, `decideContainerLease`.

Bun 1.4.4 in-memory benchmark, 100 day rows, those same rows plus 25 legacy
holds in the all-usage scan, and 25 reservations: median / p95 **0.034 / 0.049 ms**
versus **0.163 / 0.210 ms** previously (20 warmups, 100 samples). For 100
expiry comparisons, median / p95 was 0.25 / 0.81 µs versus 0.36 / 0.76 µs
(500 warmups, 1,000 samples of 20 scans with one limits calculation per sample).
These timings exclude storage and HTTP.

### Settings retention and OAuth expiry (2026-12-26)

`settings_retention.blood` supplies the ordered daily scans (`metric:`,
`alert:`, `alertMark:`, `usage:`) and computes the cutoff from
`SETTINGS_USAGE_RETENTION_DAYS_BLOOD`. The host constructs the UTC date with
`Date.toISOString()` so native range errors propagate. Only the ten-character
date slice of a daily key reaches Blood. `valid_reservation_date_text` checks
syntax; even impossible dates can expire. An old usage row is retained when
`reserved === true`. Consecutive matching day slices reuse a classification,
while every eligible row gets its own reserved check.

Source dates use `sul_stored_date_text` for calendar validity. Invalid dates
suppress the second read. Valid dates trigger a comparison read even at the
cutoff. A changing getter keeps JS relational coercion. The host awaits each
delete in list order, counts completed deletions, and calls the existing
conversation registry cleanup before listing OAuth entries.

OAuth issuance uses the clock to compute a ten-minute deadline. Only relative
lifetime is passed to the expiry predicate; OAuth keys, state strings and
stored values stay on the host. Positive lifetime permits consumption,
negative lifetime permits pruning, and equality permits neither. Consumption
deletes before validation and skips the clock for nonnumeric entries.

Compared with `3556cc32`, 15,600 pruning combinations, 24 injected stop
positions and 174 deadline/expiry cases matched, including list, getter and
delete traces, native errors and removal counts. For a Bun 1.4.4 in-memory
benchmark, each of six scans returned 100 rows. The registry helper returned
three and async deletes were stubbed. Both versions reported 286 removals.
Across two runs (20 warmups then 100 samples each), median / p95 milliseconds
were 0.064 / 0.118 and 0.096 / 0.363 previously, 0.041 / 0.072 and
0.071 / 0.086 after migration. These timings exclude storage I/O.

### Slack control history and event deduplication

`state_events.blood` shares `img_benign_command` and the image and workspace
repository validators' ID, kind, window and timestamp rules. The dedicated
`src/blood/state-events.ts` ABI takes scalar facts, bounded vocabulary and
ID chunks of at most 256 UTF-16 units. Only ASCII controls are checked on
encoded chunks. Original JS strings govern length, membership and equality,
so lone surrogates remain distinct from U+FFFD. Only recognized commands
and field lists are cached.

`src/state-events.ts` observes live properties in short-circuit order,
including repeated getter reads, enumerable undefined keys and sparse
`every`. The store owns clocks, UTC buckets, workspace intake writes,
serialization, coercion and state updates. Neither conversation snapshots
nor credentials are serialized. Blood decides whether to reject a claim,
request provenance or append it, protects unproven rows on benign marks,
and blocks finite timestamps for ages in [0, 86,400,000) ms.

Against `5bba14a5`, 7,380 synthetic Bun cases matched results, stored
values, ordered getter/clock/storage traces and errors (excluding Bun's
embedded source excerpts), including changing accessors, injected failures,
malformed records and TTL edges. Zero-import Wasm: 18,451,085 bytes,
SHA-256 `6d91f51f50b842399599bcb581c2e86e224d257a987b6e93d16b7e665d611ac4`.
Median µs per history check (original → port; four warmups, 21 alternating
batches): one row 0.33 → 0.77 (10,000 calls/batch), 200 rows 55.30 → 98.81
(100 calls/batch). The extra per-row Wasm calls preserve lazy reads.

### Conversation request dispatch

`conversation_route` returns ordered effects or an HTTP reply descriptor for
`Conversation.fetch` and `onRequest`. Only the stage, pathname, method and
boolean probe results enter this ABI. The Worker keeps identities, headers,
query values, Slack content, operator payloads, credentials, storage and
debug data local. Existing recovery and reconciliation parsers retain their
own contracts. `api-conversation-route.ts` freezes the four input-free plans
once per isolate.

Identity checks precede provider routing or protected dispatch. A synchronous
decline advances the plan; a promise owns the route. The passive read is the
exception: an empty result triggers legacy alarm migration before lifecycle
dispatch. Method probes remain separate, including the second method read
for operator POSTs. Only protected dispatch translates repository conflicts
and pending idle closes. Slack checks workspace cleanup before provider repair;
notice delivery remains best effort.

Against `a201daab`, 7,797 synthetic Bun cases across 48 paths matched status,
content type, body, errors and recorded effect order. Cases included changing
method and plan-ID getters, malformed JSON, injected failures and rejected
promises. With mocked collaborators, median µs per call (four warmups, 21
alternating batches of 5,000; original → port) were 1.03 → 2.07 for passive
workspace profile, 3.18 → 6.00 for lifecycle fallback, 2.70 → 3.55 for
health and 2.50 → 3.89 for upgrade preview. These measure local dispatch
overhead, excluding real storage and network latency.

Zero-import Wasm: 18,468,792 bytes, SHA-256
`ddb0aa87db27cc0505068a3846d58775322882c921addad42f4d52a6817fd0dc`.

### Worker ingress and operator forwarding

Blood supplies an ordered dispatch table. The host checks exact paths before
prefixes and keeps webhook credentials out of the routing ABI. Ticket intake
takes precedence over the GitHub wildcard. Operator previews leave the
conversation registry untouched. Cutover and upgrade share the conversation
plan validator: cutover accepts extra keys and forwards just the plan ID,
while upgrade rejects extra keys. Recovery retains its separate projection.

Against `34c96784`, 2,574 routing and validation comparisons and 2,112 mocked
HTTP traces matched. The traces cover six methods, 22 paths, eight bodies and
two upstream statuses. Median top-level classification across eleven alternating
batches rose from 0.038 to 0.069 µs. This excludes HTTP and storage work.

The combined build passed 1,687 Blood tests, 51 focused Bun tests and 117
focused Workers tests across nine files after retry. The 3 MiB framed-source
case timed out during concurrent checks; isolated with the original five-second
limit, it took 1.947 seconds. Typecheck, Blood lint and quality checks passed.
The lint ratchet also captured earlier improvements in Slack interaction
handling and the preflight test fixture. The 40-token duplication limit fell
from 37 to 32 clones and from 309 to 272 duplicated lines.

### Settings reservation cancellation and usage cutover

Blood supplies ordered preview guards, replay fields, opening amounts, conflict
messages and cancellation effects. Settings reads the original records lazily
inside the storage transaction. A prior retirement bypasses preview, and a
matching receipt returns unchanged. Cancellation validates ownership before
counting holds and deletes a released hold before writing its retirement.
Cutover copies each unsourced opening in row order, preserves stored metadata
and writes the receipt last. IDs and amounts stay in JavaScript so lone UTF-16
surrogates, signed zero and full-precision sequence numbers survive comparisons
and projection.

Against `f8740690`, 4,971 mocked transaction traces matched across both methods,
including getter reads, injected failures, clock calls, storage operations and
response bodies. In 21 alternating batches of 5,000 successful calls, median
cancellation time went from 6.75 to 6.90 µs and four-row cutover from 18.86 to
8.33 µs. These local timings include fixture creation and response consumption;
concurrent load varied, so they do not establish a production speedup.
The zero-import Wasm build grew by 2,973 bytes to 19,425,137 bytes.

### Worker readiness and API resources

Blood specifies the checks required for readiness, redacted details, response
statuses and cache headers. The Worker observes vault availability twice and
probes checkpoint storage, Settings and identity in order. GitHub remains
optional. Only the static policy crosses the readiness ABI. The same route
portal selects administrative resources, operator and interaction refusals,
Settings forwarding and conversation key errors.

Compared with `f8740690`, 8,192 mocked health traces and 360 resource requests
matched, including changing vault getters, unavailable bindings and trace IDs.
Median time per mocked health request rose from 3.68 to 4.99 µs over thirteen
alternating batches of 1,000 including fixture creation and response reads.
The locally built module passed 11 native tests, 3 Bun tests, 37 Workers tests,
typecheck and quality. Explicit integer inputs at the cancellation ABI removed
a Blood lint advisory without changing the compiled bytes. Blood lint is clean.

### Conversation budget hold transitions

Blood decides whether to reuse a proposal, acknowledge a repeated date,
write a change or refuse it. The scalar step interface asks for one observation
at a time. Dispatch checks truthiness before asking for a queue ID. Denial
and cancellation require literal false; operator reconciliation requires
literal true. Release compares only the ID and origin day.

ConversationStore still serializes the read, decision and write. The host
compares original JavaScript values, keeps markers and proposals by reference,
and spreads records only on writes. Cancellation reads phase again after the
spread so an absent phase stays absent. Successful dispatch uses the existing
turn helper, including its clock and queue updates.

Against `f8740690`, 5,653 transaction callback traces matched across the seven
methods, including injected getter failures, missing and malformed flags,
queue heads, phase changes, property ownership and reference identity.
Another 735 traces compared paired concurrent operations with storage faults
at each read or write, including recovery on the next transaction.
The zero-import module grew by 619 bytes to 19,422,783 bytes (SHA-256
`e2557db90b26128b43cddf7449adfad2c11fa85620c61770e5f2bbeeee102277`).

Median process CPU time per call in Bun, in µs (original → port): reuse
0.374 → 0.470, repeated date 0.592 → 0.816, dispatch 10.636 → 10.928,
release 0.802 → 1.107, reconciliation 0.874 → 1.690, denial 0.868 → 1.343,
cancellation 0.805 → 1.454. Each path used the serialized store with a
fixed in-memory snapshot, no-op writes and a fixed clock. Five warmups
preceded 15 alternating batches of 2,000. Concurrent host load made wall
time noisy; these numbers exclude real storage latency.

Three focused native Blood tests, 45 Bun tests and 60 Workers tests across
nine Workers files passed. Workers ran with `--maxWorkers=1`.

### Conversation permission snapshots and delivery

`state_permission_step` accepts a fact number and a boolean. Blood chooses
whether to skip (0), apply or reuse (1), or request another observation.
The entry facts are empty batch (2), current snapshot (3), current delivery
session (7), pending owner (8) and scoped clear (10). Request and session
IDs, notification objects and patches stay in JavaScript. No private bytes
enter the reusable Wasm memory.

`ConversationStore` keeps its serialized read and write boundary. Empty
batches skip storage. Snapshot comparison checks counts before `every`,
which skips holes and visits duplicates. Rebuilding still uses two native
`map`/`Object.fromEntries` passes: a hole can throw before any notice is
read. The scan reads pending ownership first; rebuild and delivery capture
the notice first. Matching rows keep their identity. A scoped clear checks
ownership before rereading pending presence.

Against `bbce383b`, 4,186 Bun traces matched results, exceptions, observed
reads and writes, stored output and reference reuse. These include failures
injected at each observed step, sparse and duplicate requests, lone
surrogates, and inherited property names. The zero-import Wasm grew by
430 bytes to 19,428,863 bytes (SHA-256
`a3180660126539b58e615931f9b8c91e564774aae0ee31f0130f390e67846f94`).

Median Bun process CPU time in µs per serialized call, before → after:
unchanged sync 0.624 → 1.361, rebuild 0.904 → 1.520, remember 0.701 → 1.023,
clear 0.775 → 1.215, update 0.687 → 0.894. Five warmups preceded 15
alternating batches of 2,000 per version with a fixed one-row snapshot
and no-op writes. These measurements exclude real storage latency.

### Stow check history

The Stow history steps enforce the 64-revision bound before each read, check
the returned revision ID before inspecting files and charge the imported base
against the 4 MiB total. Native check publications preserve their predecessor
only if the Git tree matches. The host compares paths, original bytes, file
modes and repository receipts in the original order. The history ABI receives
only scalar observations and sizes.

Against `f8740690`, 792 mocked histories matched, covering cycles, wrong IDs,
missing parents, byte and depth boundaries, import errors, injected failures
and check-only revisions. Median time for eight changes plus their base rose
from 3.82 to 6.25 µs over thirteen alternating batches of 1,000, excluding
real Git and Stow I/O. Four native, 70 Bun and 18 Workers tests passed, as did
typecheck and quality. The branch lint scan excluded the pre-existing
`.board/rb-diff.ts` via temporary configuration.

### Worker onboarding and GitHub callback

`onboarding.blood` supplies the route observations, effect transitions and
reply layout for `handleOnboarding` and `handleGithubCallback`. The dedicated
`wasm-worker-onboarding.js` bridge uses the existing proxy allowlist. Only
step IDs and boolean observations cross the new scalar ABI. The Worker owns
GitHub credentials, OAuth state, CHS vault key derivation, checkpoint bytes,
JSON field evaluation and I/O. It reads provider status only when Settings
has no connection timestamp and decodes only a successful status response.
A missing vault logs the skip under the existing encryption policy. A failed
checkpoint still permits completion without recording a new connection.

Two temporary Workers differentials against `bbce383b` matched 274 mocked
traces: 144 route/response combinations and 130 order and fault cases with
instrumented getters, settings, snapshot writes and GitHub calls. No live
requests. Two focused native tests, eight Bun tests and eleven Workers tests
(`--maxWorkers=1`) passed. Blood check and lint were clean. Six lint
allowances were removed. The zero-import Wasm grew by 1,897 bytes to
19,430,330 bytes (SHA-256
`4e810a7c3872f3f45e0313cf07eb418fd1e55f9cf42f1ef3157fb051c78ea2f2`).

Bun 1.4.4 median process CPU per call in µs (original → port): status
1.248 → 1.506, finish 1.066 → 1.784, callback 1.486 → 2.070. The extracted
handlers used in-memory settings, a recorded connection with an unavailable
checkpoint and a successful mock GitHub profile. One warmup and seven
alternating batches of 1,000 calls per version exclude real I/O latency.

### Credential operation presets

The Worker and standalone broker read one table at module initialization.
Aboiteau requests only Resend, Cloudflare and GitHub from the CHS Blood
catalog at `48a7b767d29befb5a08ac417ef97d556bb6cccb3`. Google Search Console
remains disabled. The TypeScript portal restores the shared GET object,
preserving reference equality and the exported table's property order.

The complete table and ten lookups matched the previous module, including
inherited keys and unknown providers. The CHS rules matched all four
TypeScript presets on Blood 0.0.19 and 0.0.22. Median cached lookup time was
10.83 ns before and 9.59 ns after over thirteen alternating batches of
100,000. These timings exclude module initialization. The branch passed
1,695 Blood tests, 21 Bun tests across both hosts, 20 Workers tests,
typecheck, quality and Blood lint. The Wasm has zero imports.

### Settings Durable Object dispatch

Blood exports one ordered plan at initialization. The host matches paths
locally and checks methods exactly, only after a path match. The routing ABI
takes no request input. Intake bypasses the promise tail; credential POSTs
join it directly. Other requests probe provider jobs, then accounting, before
the remaining handlers and the auth/404 fallback. A successful probe or
exception stops evaluation. Domain handlers retain their own verb checks.

Against `c0fcdaf8`, 46 paths × 9 method strings matched on status, headers,
body or thrown error, body consumption and ordered storage calls with empty
mock storage and `{}` bodies. Median time per fetch was 4.35 µs before and
3.89 µs after across six GET paths, one warmup and nine alternating batches
of 1,200 per version in Bun. This excludes startup and real I/O. One focused
native test, 45 Bun tests, 42 Workers tests, typecheck, quality and Blood
build/check/lint passed. The rebuilt Wasm has zero imports.

### Conversation repository selection and acknowledgements

`state_repository.blood` supplies the allowed pre-start fields and requests
observations in order. A stored binding takes precedence over freshness.
An import checks the receipt and incoming identity before reading prior
evidence. Matching retries skip storage writes unless a pending binding
still needs to be resolved. The host reuses the Blood repository parsers,
selection comparison and Slack history checks. The new ABI receives only
scalar facts; unknown keys, private state and object references stay local.

Against `c0fcdaf8`, 2,226 two-attempt scenarios matched on results, errors,
storage reads and writes, getter traces and candidate identity. They included
malformed state and lost write acknowledgements. A local in-memory benchmark
alternated eleven measured batches of 1,500 operations per version after
warmup, evenly mixing fresh selection, receipt retry and import retry.
Median time was 21.25 µs per operation before and 20.49 µs after. These
measurements exclude Durable Object storage latency.

Focused runs passed 18 native Blood tests, 27 Bun tests and 18 Workers
tests with one worker. The rebuilt Wasm has zero imports. The migration
removed the freshness helper's complexity allowance.

### Worker conversation forwarding

Blood supplies a cached forwarding table for intake, workspace operations,
messages, event streams, deletion, permissions and unmatched requests. The
host applies the ordered rules locally so these checks never send path
segments or event cursors to Wasm. Against `66710e9b`, 1,764 mocked traces
matched including method getter order, empty and absent cursors, response
status, recording and deletion cleanup. Median mocked GET time was 2.30 →
2.49 µs across thirteen alternating batches of 1,000. Ten native, six Bun
and 57 Workers tests passed. Typecheck and quality passed with the existing
`.board/rb-diff.ts` excluded from the scratch lint scope.

### Archive framing

The buffered and streaming readers use scalar Blood steps for lengths, magic
bytes, completion and trailing data. The stream reader waits for fragments
and ignores the chunk size as before. Workspace checks and archive writes
share one encrypted-length calculation. Keys, IVs, ciphertext, plaintext,
authenticated encryption, byte views and stream operations stay in the host.

Against `c0fcdaf8`, 2,057 length and reader comparisons matched across both
writers and all prefix lengths of eight fixtures. Median buffered 1 KiB
decryption rose from 28.92 to 33.09 µs in thirteen alternating batches of
100. One native suite, seven Bun and 32 Workers tests passed, plus typecheck,
Blood check and lint, and quality excluding the existing `.board/rb-diff.ts`
from scratch lint configuration. Two complexity allowances and one strict
test diagnostic were removed.

### Workspace egress

The Internet policy module supplies the interceptor's scheme/port table,
method refusals, exact and prefix header exclusions, settings constraints,
hash domain, manual redirect mode and refusal responses. The host applies
this cached table to WHATWG URL and Headers observations. Credentials, header
values and bodies stay out of the table ABI. Existing agent and Internet
policy helpers still validate the scope and destination.

Against `6eed0c5e`, 4,104 mocked traces matched across six URLs, six methods,
19 headers and six scope/settings conditions. Median mocked GET rose from
1.82 to 2.01 µs across thirteen alternating batches of 1,000. Seven native,
eight Bun and nine Workers tests passed, along with typecheck, Blood check
and lint, and quality (existing `.board/rb-diff.ts` excluded in scratch).

### Conversation queue cancellation, stops and settlement

`state_queue.blood` checks FIFO ownership, admission claims, active turn
eligibility and stop evidence. A claimed head cannot be cancelled, but a
later waiting entry can. Only a verified observation overrides a failed
outcome. The host samples the clock before checking whether to mark a
cancellation settled. It keeps the original serialized transaction, queue
slices, spreads, and archive writes. The new exports accept only numeric
stages and boolean observations. Existing `turns.blood` calls still handle
record lookup, evidence, transitions, revision blocking and queue clearing
through their existing JSON interface.

Against the store at `c3a2268b`, 4,320 calls matched on results, exceptions,
clock and storage order, serialized writes and retained references. Cases
included missing IDs, malformed entries, throwing getters and storage faults.
Both stores used the same turn helpers. A Bun benchmark with a fixed in-memory
snapshot alternated nine measured batches of 1,100 calls per version after
warmup. Median time was 29.99 µs before and 26.00 µs after, excluding real
storage latency. Focused runs passed 25 native tests, 57 Bun tests and 46
Workers tests with one worker. Blood build, check and lint, typecheck and
quality passed. The rebuilt Wasm has zero imports.

### Queue insertion, tool activity and cleanup

Queue insertion reuses the default Blood capacity. Replacement checks the
admission claim instead of capacity. Scalar tool observations check the
active turn and session before reading timestamps. The start boundary is
inclusive and the last observation is exclusive. No tool or message payload
is passed to the new scalar calls.

Conversation cleanup checks for unresolved work both before draining and
inside the usage fence. The existing conversation ABI supplies refusals,
active phases, lazy work probes and ordered deletion effects. Reply and
access cleanup still run together. Only constant decisions are cached.

Against `67b64fe2`, 5,000 queue and activity traces matched. Against
`20c0ee48`, 480 cleanup traces matched including refusal paths, injected
exceptions and ordered calls. Thirteen alternating batches measured 2.95 →
3.17 µs per mocked queue/activity operation (1,000 per batch) and 3.00 →
7.29 µs per successful mocked cleanup (500 per batch). The first cleanup
run was 4.05 → 16.83 µs under load. No real storage latency is included.

The integrated run passed 1,712 Blood tests (1,695 cached), 48 focused Bun
tests and 44 Workers tests. Typecheck, build, check, lint and quality passed.
Quality excluded the three unrelated `.eval.*` snapshots. The conversation
file limit fell by two lines and the active-work complexity allowance was removed.

### Stored conversation reads and patch guards

Blood selects the current queue or legacy singleton, supplies its defaults,
and orders protected patch keys. The host preserves the spread order and
repeated getter reads, including the legacy acceptance of arrays in object
fields. Stored values and queued messages stay on the host.

Against `3677acd6`, 10,000 mixed stored rows and 1,500 getter/fault traces
matched. Median normalization increased from 0.196 to 0.367 µs across
thirteen alternating batches of 10,000. Eight native, 59 Bun and 53 Workers
tests passed, plus build, check, lint, typecheck and quality. The previous
read complexity allowance was removed.

### Settings operator reconciliation (2026-12-26)

`settings_operator.blood` supplies the historical day classification, ordered
blockers and preview guards, replay field selection, conflict labels, statuses
and write order. The dedicated ABI accepts flags and numeric totals. IDs,
receipts, proposals and evidence stay out of these new calls. The existing
source inventory, budget arithmetic, key builders and digest helpers retain
their own contracts.

Settings reads each predicate lazily, hashes the original JSON field order,
and preserves repeated observation blockers. It adds aggregate values in JS
before the finite check so malformed values retain their coercions and errors.
Measured imports write aggregate, source and coverage before the common hold
deletion, retirement, receipt and owner writes in the same transaction.

Against `20c0ee48`, 1,820 trace comparisons across 23 scenarios including
injected failures matched getters, storage operations, clock calls, canonical
JSON, responses and errors. A Bun benchmark of successful measured applies
with mock storage, ledger, budget, keys and digests took 15.98 µs before and
16.83 µs after (median of nine alternating 10,000-call batches after two
warmups). This excludes real I/O and startup. Wasm grew by 2,681 bytes to
19,448,123 bytes with zero imports.

### Conversation admission, checkpoint and recovery wakes

`conversation_wakes.blood` takes one numeric step and one boolean observation
per call. Queue IDs, reservation details, session IDs and deadlines stay in
the host. Retry handlers check admission, pump and recovery activity in that
order. Recovery checks its own activity first. A missing checkpoint deadline
uses the Blood checkpoint delay; zero still triggers a patch without reading
the fallback clock. The queue delay and stale-action rules use the existing
Blood helpers.

A stale admission must still belong to the wake inside the transaction.
The current head determines the new phase. After the patch, a remaining
head permits scheduling with the original queue ID and deadline. A dispatched
wake can resume observation without sending the prompt again.

Against `67b64fe2`, 4,800 in-memory handler calls and 4,800 repeats with an
injected fault matched on results, errors, getter and clock order, writes,
transactions, logs and scheduled jobs. These included 37 errors from queue
getters changing between reads. A further 1,125 combinations of changing
queue getters matched across admission, post-drain and stale recovery reads.
A Bun benchmark with equal batches of admission, checkpoint, stale and
dispatched wakes alternated nine
measured batches of 8,000 calls per version after two warmup rounds. Median
time rose from 0.41 to 1.16 µs per call with a fixed clock and mocked I/O.

Focused runs passed 11 native, 20 Bun and 27 Workers tests (one worker).
Blood build, check and lint, typecheck and quality passed. The Wasm has
zero imports.

### Conversation client recovery, preparation and workspace sync

`conversation_client.blood` orders the host's observations. The typed ABI
takes a step and a boolean, or the numeric failure count for the recycle
threshold. Error objects, message text, credentials, bindings, ports and
generation IDs stay in the host. The five policy exceptions short-circuit
before transport and slow-start checks. A second counted failure resets the
counter even when no port was borrowed. With exclusive access, port identity
must match before reading the generation. Only a confirmed stop releases the
lease, including after a failed bound start.

Preparation checks maintenance before repair and samples repair activity
again after readiness. Startup validates the stored binding before selecting
an image, obtaining a token and acquiring a lease. Workspace sync reuses the
wake activity checks and launches all three pending probes together only
after the local checks pass.

Against `d8758ff3`, 3,136 in-memory cases plus 13,496 injected-fault
comparisons matched across the four methods. The harness traced prototype
and getter reads, clock calls, error and port identity, counters and effects.
A fixed-clock Bun benchmark with mocked I/O and equal shares of the four
methods measured 1.91 µs before and 2.27 µs after per call, including fixture
setup (median of nine alternating 8,000-call batches after two warmups).
The zero-import Wasm grew by 1,178 bytes to 19,458,776 bytes.

### Conversation identity, running lease adoption, context and delivery

The Conversation route module exports `conversation_boundary` for ordered
boolean probes. The host compares keys and sends only the result. A canonical
mismatch stops before reading the bound key. Binding rechecks ownership.
Native lease adoption checks container, transport, URL and onboarding before
running state, stored intent and renewal job. Only scheduling reads the clock.

The existing route replies supply identity mismatch (400), missing session
(404) and context failure (502). Storage errors propagate. Context messages
and error details stay in the host. Delivery reads storage only for a nullish
turn and copies only for a truthy turn. Append, SSE and Slack share one event;
the explicit Slack opt-out is read after publication.

Against `c0ff6c65`, 1,476 mocked cases and 7,019 injected failures matched
on getter and effect traces, response status and body, event references and
propagated error identity. A fixed-clock Bun benchmark including fixture setup
measured 0.68 µs before and 0.95 µs after per call (equal shares of the four
paths, median of nine alternating 8,000-call batches after two warmups).
The rebuilt Wasm is 19,454,336 bytes with zero imports.

### Settings request validation and writes (2026-12-26)

`settings_validation.blood` supplies page and recovery patterns, ordered
guards, owner effects, proof and secret gates, combined permission limits,
errors and write fields. The dedicated ABI takes flags and counts only.
The host retains cursor text, IDs, proposals, proof bytes, vault keys and
values. Existing collector, proposal, settings and bounds helpers retain
their own contracts.

The host captures cutover fields before checking them, hashes only parsed
proposals, and checks vault availability before reading the body. Settings
PUT starts both reads together and bumps the version after checking merged
rules. Onboarding reads the patch first, merges it and keeps the version.

Against `d8758ff3`, 1,124 mocked handler comparisons matched responses,
errors and effect traces with a fixed clock. Successful cutover validation
in Bun took 0.227 µs before and 0.293 µs after (median of seven 30,000-call
batches after warmup, excluding JSON parsing and storage). The Wasm grew
2,957 bytes to 19,460,555 bytes and has zero imports.

### Settings daily totals and counters

Daily usage reuses the Blood legacy-owner and positive-amount helpers and
preserves input/output reads, conversation deduplication, field order and
the warning-count shortcut. The budget ABI supplies counter defaults, lease
and warning keys, validation errors and the mark-before-receipt alert plan.
The host retains JS addition, date bucketing and storage access.

Against `c9282e13`, 4,000 mocked traces matched across eight actions including
storage failures and non-finite counters. Median time was 3.86 → 4.10 µs
across thirteen alternating batches of 1,000. Four native tests, 57 Settings
Bun tests and 25 Workers tests passed. Build, check, lint, typecheck and
quality passed with `.board/rb-diff.ts` excluded in scratch configuration.

### Worker access and session selection

The Worker caches Blood's `dispatch` and `access` tables. After the body
limit, the host invokes each named handler in order. Account routes can
decline synchronously; MCP and tenancy can decline after an await.
Authentication failures and access denials return before cookie merging.
The setup gate precedes MCP interaction checks. Automation DELETE still
matches the suffix independently of the conversation prefix.

The access matcher uses local path comparisons and the existing API, MCP
or session classification. It sends no identity, URL segment, cookie or
credential to Wasm. The interaction rules also supply forwarding targets.
Only GET selects session context; agent selection delegates method checks
to its handler. Other requests reach the browser boundary before the API.

In the initial migration, 6,192 mocked traces against `f8a970f6` matched for handler order, method
reads, refusals, exceptions, authority flags and cookie merging. Median
mocked MCP question denial took 3.79 → 1.25 µs over thirteen alternating
batches of 1,000. The compatibility follow-up retained all original
`workerRouteStep` operations and the `isConversationInteractionRequest`
predicate, which shares the host matcher with forwarding. All 2,509 Wasm
export names and kinds matched `f8a970f6`, as did 960 route-step comparisons,
84 agent paths and 1,152 interaction cases. The rebuilt Wasm is 19,462,325
bytes. Focused checks passed: 22 native, 13 Bun and 81 Workers tests.

### Slack destination verification

The Worker validates parsed JSON using field count, UTF-16 lengths, nullable
markers and the revision. The shared browser-facing Zod contract remains
available. The destination comparison previously left the bot token in
reusable memory. It now uses the existing private instance helper, which
clears the input and every memory page in `finally`. A synthetic marker
test failed before the change and passed afterward.

All 8,000 request checks matched the strict schema, and 400 token comparisons
matched the previous ABI. Valid request checks measured 0.60 → 0.033 µs
(thirteen alternating batches of 10,000). Isolation increased the comparison
from 7.36 µs to 1.40 ms (nine alternating batches of 20). This comparison
runs after the Slack probe. No live Slack requests were made.

Passed 18 native tests, 13 Bun tests, 15 Workers tests, build, check, lint,
typecheck and quality.

### Settings OAuth state

Blood selects refusal, issue or consumption from two booleans, and supplies
the storage prefix and missing-state error. The host retains the state value,
key coercion and storage. Consumption deletes before the existing expiry
check samples the clock, including on replay and at the expiry boundary.

Against `61294f24`, 2,366 traces matched including coercions, clock order and
injected failures. Thirteen alternating batches of 1,000 successful mocked
calls measured 0.90 → 0.67 µs per call. Four native, 57 Settings Bun and six
Workers tests passed. Build, check, lint, typecheck and quality passed with
the pre-existing `.board/rb-diff.ts` excluded in scratch configuration.

### Conversation reply archives and history

`state_events.blood` shares the 200-entry window and selects archive
deletions, reply candidates, workspace replay outcomes and phase no-ops.
Changed phases still use `canTransition`; turn records still use `turnByID`.
The new calls receive only command codes and scalar observations. The host
keeps maps, sets, strict ID comparisons, text and ordered storage operations.
Eviction reads kind first. Live history reads identity first, rechecks the
selected kind and scans for other output only when the reply is undefined.
The host caches the two Blood outcomes per scan step, never event data.

Against `e788db49`, 526 differential cases matched, including injected
getter and storage exceptions. In 13 alternating batches of 3,000 mocked
reads of a 200-entry log, median time rose from 6.80 to 8.89 µs for the
newest hit and from 9.30 to 9.81 µs for the oldest.

Ten native, 85 Bun and 32 Workers tests passed. Build, check, lint,
typecheck and quality passed with the pre-existing `.board/rb-diff.ts`
excluded by a temporary ESLint config. The event window test no longer
needs a non-null assertion, removing one lint allowance.

### Settings operator import and historical opening (2026-12-26)

The existing `settings_operator_policy` export now specifies the live hold
checks, rejection conditions for retirement and each measured import stage,
amount field pairs, blocker requirements and preview evidence. Historical
opening and observation blockers share the same ordered unsourced/positive
test. The host keeps storage and clock reads lazy, preserves opening object
identity, and performs spread and JS addition before the finite check.
The policy requires no new Wasm parameters or private records.

Against `93b9ff8e`, 874 comparisons over 23 scenarios matched getter, storage
and clock traces, responses, blocker lists and errors, including injected
failures. Successful measured applies took 3.49 µs before and 3.82 µs after
in Bun (median of nine alternating 10,000-call batches after two warmups;
mock storage, snapshot, keys, digest and clock; no response body read).
The committed Wasm grew by 396 bytes to 19,462,407 bytes.

### Conversation command notices

The route ABI now supplies check refusals, steering outcomes, the provider
repair thread pattern, the provider response limit and source failure text.
The host checks native Error identity, compares against the exported canary
channel and applies the pattern locally. It reads the original error again
only when formatting a failed steering response, preserving unpaired UTF-16
surrogates. No callback error text or thread key enters Wasm.

Against `f8a970f6`, 9,456 comparisons matched, including changing thread keys
and injected getter failures. In thirteen alternating batches of 100,000
steering notices, the median increased from 15 to 107 ns per notice; a
repeat under load measured 14 to 164 ns. The integrated build passed 1,732
Blood tests (eight cached), 35 focused Bun tests and 43 Workers tests.
Build, check, lint, typecheck and quality passed with the three unrelated
`.eval.*` snapshots excluded. Constructor and file limits fell by nine lines.

### Workspace publication access

The publication access portal takes a detached credential snapshot, passes
only a blank or nonblank string to Blood and restores the untrimmed value
only on success. Malformed non-null token types use private memory to
preserve decoder refusals. A synthetic marker was present immediately after
a successful call before this change. Both idle and busy paths now pass
the memory check. The module and public ABI are unchanged.

Against `d355baca`, 6,486 comparisons matched including whitespace, lone
surrogates, malformed input and getter failures. Thirteen alternating
batches of 1,000 successful calls measured 1.01 → 1.26 µs per call.
All 26 publication Bun tests, one Slack publish Workers test, typecheck
and quality passed. Quality excluded the pre-existing `.board/rb-diff.ts`.

### Slack destination token projection

For two string tokens, the adapter now replaces the pair with equality
markers on a detached snapshot. The Blood fence still compares the team,
token and bot. Missing or malformed tokens retain the isolated fallback.
The test checks that the input is unchanged and memory excludes the marker
after both paths. All 768 comparisons matched the original direct ABI,
including nulls, malformed fields and lone surrogates. Nine alternating
batches of 20 comparisons measured 1,655 → 5.34 µs for string tokens versus
the isolated implementation. Six Bun and 15 Workers tests passed, along
with typecheck and quality (excluding pre-existing `.board/rb-diff.ts`).
