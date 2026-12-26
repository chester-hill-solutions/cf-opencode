# G1 qualification receipt — g1-c-parity

- Schema: g1-qualification/v1
- Run: g1q-1215aq
- Generated: 2026-12-15T22:38:04.825Z
- Commit: 356b344b1ca01f20e4250476c4ff2f00260b78e1
- Images: base registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-base@sha256:3d0e849d2d4549ef232dcd8f6ea8c5071f4e377628efa1d71e8ed5f83008096d; evented registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-evented@sha256:3d0e849d2d4549ef232dcd8f6ea8c5071f4e377628efa1d71e8ed5f83008096d
- Profile: custom-1cpu-2gib
- Environment: g1q-1215aq (g1q-1215aq-worker.chester-hill-solutions.workers.dev), tenancy strict
- Migrations: 0001_tenancy.sql, 0002_auth_identity.sql, 0003_work_run_transfers.sql, 0004_api_keys.sql, 0005_tenancy_quota.sql, 0006_quota_integration.sql
- Checks: 2/5 passed
- Cleanup confirmed: true

| Check | Expected | Observed | Pass |
|---|---|---|---|
| g1-c.submit.idempotency_parity | CLI/neutral/MCP submit idempotency and control parity | expected=duplicate idempotency same digest replays original turn; changed digest 409; steer idle 409 no_active_turn; interrupt observes stop and preserves follow-up; residual=synthetic fake backend; no paid inference or provider side effect; idempotentReplay=true; changedDigestRejected=true; steerWithoutTurnRejected=true; interruptSettled=false; duplicateTurnAbsent=true; cliStatus=true; neutralStatus=200; mcpStatus=200; turnIDMatched=true; parityMatched=false; turnID=turn_51d54a1a-c17d-4f3a-a5e0-84966be7100f; secretsAbsent=true | false |
| g1-c.status.runtime_parity | status/runtime fields match across neutral, CLI and MCP | expected=same turn ID, running state, held accounting, runtime generation and unsettled cancellation across clients; unknown is not settled; residual=synthetic turn; timeout policy is observe-and-alert and never claims the provider stopped; client=cli+neutral+mcp; turnID=turn_720d43b3-6a8d-4ab3-87d7-1f928264dc72; turnIDMatched=true; parityMatched=true; neutralStatus=200; cliStatus=200; mcpStatus=200; accountingState=held; unknownNotSettled=true; secretsAbsent=true; timeoutStatus=observe_and_alert_not_provider_stop | true |
| g1-c.interactions.question_answer_parity | pending questions/answers first-wins across clients; unreadable 503 | code=not_pending | false |
| g1-c.cancel.reconnect_parity | cancel/hold/settlement, queued cancellation, SSE resume/reset and restart identity | expected=cancel active is requested with observedStop proof and unsettled held accounting; queued cancel clears only entry; SSE resumes by ID, resets expired cursor, restart keeps turn identity; residual=timeout policy is observe-and-alert and never claims provider stopped; no paid inference; cancelStatus=202; cancellationRequested=true; cancellationObservedStop=false; cancellationSettled=true; holdRetained=true; leaseReleased=false; queuedClearedOnly=false; sseResumed=true; resetFrames=false; sameTurnIdentity=true; timeoutStatus=observe_and_alert_not_provider_stop; secretsAbsent=true | false |
| g1-c.manual_phases_gated | Work/browser and Slack E27 phases gated as manual follow-ups | expected=Work/browser and Slack phases are gated manual follow-ups; parity harness does not claim them; residual=Work Playwright E20/E26 UX, browser restart and Slack E27 workspace/app phases require approved manual fixtures; browserPhaseGated=true; slackPhaseGated=true; parityMatched=true | true |

## Limitations
- G1-C parity suite runs neutral HTTP/SSE, CLI (tools/cli/main.ts) and MCP tool calls against the same synthetic fake backend.
- It covers submit/idempotency, status/runtime fields, pending question/answer first-wins, cancellation/hold/settlement, SSE Last-Event-ID resume/reset and restart turn identity.
- Work/browser (E20/E26) and Slack (E27) phases remain gated manual follow-ups; no Playwright/browser or Slack call is made offline.

## Residuals
- Deployed receipts still require user-approved staging, an approved synthetic provider fixture and no paid inference unless separately capped.
- Work browser card rendering, timeout observation UX and Slack restart/continuation must be run manually on approved staging.
- No secret/raw prompt or model reply is recorded; only status, IDs, counts and booleans are emitted.
