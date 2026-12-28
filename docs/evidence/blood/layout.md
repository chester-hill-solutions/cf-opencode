# Source layout and loading paths

[Backend guide](../../blood-backend.md#historical-evidence) · [Previous](integration.md) · [Next](ports.md)

Historical snapshot from `ebe0135b:docs/blood-backend.md`, lines 88–414.
Results and references to “current” apply to the revisions described below.

## Layout

| Path | Contents |
| --- | --- |
| `blood/workspace.blood` | Links the backend to the pinned [CHS encoding subset](../../../blood/vendor/encoding/README.md) for offline builds |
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
