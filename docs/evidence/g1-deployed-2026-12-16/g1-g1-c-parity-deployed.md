# G1 qualification receipt — g1-c-parity

- Schema: g1-qualification/v1
- Run: g1q-1216g1c4
- Generated: 2026-12-16T04:25:01.147Z
- Commit: 55664365289d28e0426cc69fd8cb59c6e631efda
- Images: base registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-base@sha256:b444bc4525241aca881db1c7fd47e775554d0b4901f4edde3883321dc0760abe; evented registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-evented@sha256:b444bc4525241aca881db1c7fd47e775554d0b4901f4edde3883321dc0760abe
- Profile: custom-1cpu-2gib
- Environment: g1q-1216g1c4 (g1q-1216g1c4-worker.chester-hill-solutions.workers.dev), tenancy strict
- Migrations: 0001_tenancy.sql, 0002_auth_identity.sql, 0003_work_run_transfers.sql, 0004_api_keys.sql, 0005_tenancy_quota.sql, 0006_quota_integration.sql
- Checks: 5/5 passed
- Cleanup confirmed: true

| Check | Expected | Observed | Pass |
|---|---|---|---|
| g1-c.submit.idempotency_parity | CLI/neutral/MCP submit idempotency and control parity | expected=duplicate idempotency same digest replays original turn; changed digest 409; steer idle 409 no_active_turn; interrupt observes stop and preserves follow-up; residual=synthetic staging model fixture; no paid inference or external provider side effect; interrupt stop proof is observed asynchronously from turn status; idempotentReplay=true; changedDigestRejected=true; steerWithoutTurnRejected=true; interruptSettled=true; duplicateTurnAbsent=true; cliStatus=true; neutralStatus=200; mcpStatus=200; turnIDMatched=true; parityMatched=true; turnID=turn_5c0a22df-1df1-4d19-9bad-b74544ca9711; secretsAbsent=true | true |
| g1-c.status.runtime_parity | status/runtime fields match across neutral, CLI and MCP | expected=same turn ID, running state, held accounting, runtime generation and unsettled cancellation across clients; unknown is not settled; residual=synthetic turn; timeout policy is observe-and-alert and never claims the provider stopped; client=cli+neutral+mcp; turnID=turn_76f9e066-e319-46b9-a0e5-1c3e75aded5e; turnIDMatched=true; parityMatched=true; neutralStatus=200; cliStatus=200; mcpStatus=200; accountingState=held; unknownNotSettled=true; secretsAbsent=true; timeoutStatus=observe_and_alert_not_provider_stop | true |
| g1-c.interactions.question_answer_parity | pending questions/answers first-wins across clients; unreadable 503 | expected=pending question visible identically; wrong-turn 409 foreign_turn; first answer accepted; repeat 409 not_pending; unreadable 503 not [] when fault seam exists; residual=synthetic permission question; Work browser card rendering remains a manual E20 follow-up; unreadable 503 is exercised via fault seam offline and recorded skipped without one on deployed staging; client=cli+neutral+mcp; answerAccepted=true; answerRefused=true; unreadableStateRefused=skipped_no_fault_seam; parityMatched=true; turnIDMatched=true; mcpStatus=200; neutralStatus=200; cliStatus=200; secretLeak=false | true |
| g1-c.cancel.reconnect_parity | cancel/hold/settlement, queued cancellation, SSE resume/reset and restart identity | expected=cancel active observes stop with held unsettled accounting; queued cancel clears only queued entry; SSE resumes by cursor; restart keeps identity; residual=timeout policy never claims provider stopped; no paid inference; expired-cursor reset needs a pruned event log, so resetFrames is residual not required on a fresh log; cancelStatus=202; cancellationRequested=true; cancellationObservedStop=true; cancellationSettled=true; holdRetained=true; leaseReleased=false; queuedClearedOnly=true; activeObservedRunning=true; activeSubmitStatus=200; queuedStatus=202; queuedCancelStatus=202; queuedSubmitAttempts=1; queuedSubmitRateLimited=false; queuedSubmitRetryAfter=null; queuedSubmitWaitMs=0; queuedSubmitCode=; queuedCleared=true; queuedCancelObservedStop=false; queuedCancelSettled=true; activeTurnPresent=true; activeTurnState=running; queuedTurnState=cancelled; queuedTurnCleared=true; noQueuedTurnsRemaining=true; queueDepth=0; sseResumed=true; resetFrames=false; sameTurnIdentity=true; timeoutStatus=observe_and_alert_not_provider_stop; secretsAbsent=true | true |
| g1-c.manual_phases_gated | Work/browser and Slack E27 phases gated as manual follow-ups | expected=Work/browser and Slack phases are gated manual follow-ups; parity harness does not claim them; residual=Work Playwright E20/E26 UX, browser restart and Slack E27 workspace/app phases require approved manual fixtures; browserPhaseGated=true; slackPhaseGated=true; parityMatched=true | true |

## Limitations
- G1-C parity suite runs neutral HTTP/SSE, CLI (tools/cli/main.ts) and MCP tool calls against the same staging synthetic model fixture (G1_SYNTHETIC_PROVIDER=g1c-v1) or offline fake backend; zero paid inference.
- It covers submit/idempotency, status/runtime fields, pending permission question/answer first-wins, cancellation/observed-stop/hold, queued cancellation, SSE Last-Event-ID resume and restart turn identity.
- Work/browser (E20/E26) and Slack (E27) phases remain gated manual follow-ups; no Playwright/browser or Slack call is made offline.

## Residuals
- Deployed receipts require user-approved disposable staging with the candidate image rebuilt to include runtime/opencode/g1c-fixture and staging Worker vars G1_SYNTHETIC_PROVIDER=g1c-v1 + OPENCODE_MODEL=g1c-fixture/fixture; no paid inference is used.
- Expired-cursor SSE reset requires a pruned event log and is recorded as a residual (resetFrames observed, not required on a fresh log); unreadable-questions 503 is exercised only when a fault seam is available offline.
- Work browser card rendering, timeout observation UX and Slack restart/continuation must be run manually on approved staging; timeout policy is observe-and-alert and never claims the provider stopped.
- No secret/raw prompt or model reply is recorded; only status, IDs, counts and booleans are emitted.
