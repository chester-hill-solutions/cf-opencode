# G1 qualification receipt — r1-8-extended

- Schema: g1-qualification/v1
- Run: g1q-1216r18xd
- Generated: 2026-12-16T01:07:37.930Z
- Commit: 455f5aaba1ccc241928723ad746be57785b88269
- Images: base registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-base@sha256:e29aeccb32d8437cbf89dfad70698cd7dd5a55a658779f11e765f3b3cdce6ef2; evented registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-evented@sha256:e29aeccb32d8437cbf89dfad70698cd7dd5a55a658779f11e765f3b3cdce6ef2
- Profile: custom-1cpu-2gib
- Environment: g1q-1216r18xd (g1q-1216r18xd-worker.chester-hill-solutions.workers.dev), tenancy strict
- Migrations: 0001_tenancy.sql, 0002_auth_identity.sql, 0003_work_run_transfers.sql, 0004_api_keys.sql, 0005_tenancy_quota.sql, 0006_quota_integration.sql
- Checks: 10/10 passed
- Cleanup confirmed: true

| Check | Expected | Observed | Pass |
|---|---|---|---|
| r1-8.storage.bytes_refusal | 429 storage metric=bytes admission refusal; seeded prior storage and R2 unchanged | status=429; code=quota_exceeded; limit=storage; scope=tenant; used=60; max=60; metric=bytes; quotaMetric=bytes; storageRefused=true; priorArchiveIntact=true; metricMatched=true; residual=Deployed staging seeds quota_storage_objects rows and uses real admission preflight; the warm source-checkpoint write-refusal route requires a bound repository and is covered by offline/product tests. | true |
| r1-8.storage.objects_refusal | 429 storage metric=objects admission refusal; seeded prior storage and R2 unchanged | status=429; code=quota_exceeded; limit=storage; scope=tenant; used=1; max=1; metric=objects; quotaMetric=objects; storageRefused=true; priorArchiveIntact=true; metricMatched=true; residual=Deployed staging seeds quota_storage_objects rows and uses real admission preflight; the warm source-checkpoint write-refusal route requires a bound repository and is covered by offline/product tests. | true |
| r1-8.minutes.ceiling | daily container-minute ceiling refuses with UTC retryAt; other tenant isolated | status=429; code=quota_exceeded; limit=container_minutes; scope=tenant; used=2; max=1; retryAt=2026-12-17T00:00:00.000Z; retryAfterPresent=true; minutesExhausted=true; minutesMetered=true; tenantIsolated=true | true |
| r1-8.usd.admission_ceiling | 429 usage_usd tenant admission ceiling; caveat recorded | status=429; code=quota_exceeded; limit=usage_usd; scope=tenant; used=0.30000000000000004; max=0.25; retryAfterPresent=true; admissionCeilingCaveat=true; noHoldCreated=true; noTurnCreated=true; expected=admission ceiling over reported usage plus holds, not a provider hard spend cap; residual=reported spend may lag; estimate is not a spend ceiling; seeded quota_usage_daily row on disposable staging | true |
| r1-8.usd.unknown_blocker | unknown usage cost blocks admission instead of free headroom | status=429; code=quota_exceeded; limit=usage_usd; scope=tenant; unknownUsageBlocker=true; noTurnCreated=true; failedClosed=true; expected=unknown usage cost is a blocker under a tenant ceiling; residual=unknown usage is never treated as zero; USD admission ceiling is not a provider spend cap | true |
| r1-8.lease.stop_failed_retained | unconfirmed stop retains lease and records quota.lease.stop_failed (offline seam or explicit residual) | faultSeamAvailable=false; deployedResidual=true; verification=explicit_residual; offlineContract=fake-extensions stop_failed + test/quota-lease-stop.test.ts; residual=deployed staging has no approved fault-injection seam; no production backdoor was added. The behavior is covered offline by scripts/g1-qualification/fake-extensions.ts and product tests (test/quota-lease-stop.test.ts, test/quota-integration.test.ts). | true |
| r1-8.failclosed.lease_cutover | legacy lease keys fail closed with lease_cutover_pending (offline seam or explicit residual) | faultSeamAvailable=false; deployedResidual=true; verification=explicit_residual; offlineContract=test/quota-integration.test.ts legacy lease cutover; residual=deployed staging has no approved fault-injection seam; no production backdoor was added. The behavior is covered offline by scripts/g1-qualification/fake-extensions.ts and product tests (test/quota-lease-stop.test.ts, test/quota-integration.test.ts). | true |
| r1-8.failclosed.missing_policy_metric | missing policy 503 quota_unavailable records metric | status=503; code=quota_unavailable; failedClosed=true; metricMatched=true; leaseCount=0 | true |
| r1-8.alerts.evaluation | quota alert names/severity evaluated once; delivery gap recorded | status=200; code=; alertsEvaluated=2; alertNamesMatched=true; alertSeverityMatched=true; metricMatched=true; alertDeliveryGap=true; expected=quota aliases evaluated for notice/escalation severity; write-refusal and fault-only aliases covered offline; residual=quota.storage_rejected and quota.lease.stop_failed alerts cannot be triggered on staging without a write-refusal or fault seam; their notice/escalation rules are covered by test/alerts.test.ts and test/scheduled-alerts.test.ts | true |
| r1-8.queue.retry_metadata | queued dequeue blocked keeps retryAt metadata; runs after reset | status=200; code=; blockedCode=quota_exceeded; blockedLimit=containers; blockedScope=tenant; blockedState=blocked; queuedStatus=202; retryAt=2026-12-16T01:16:56.984Z; retryMetadataPresent=true; persisted=true; blockedVisible=true; capResetRun=true | true |

## Limitations
- R1-8 extended suite covers storage byte/object admission refusal, container-minute ceiling, USD admission ceiling and unknown blocker, queued retry metadata, unconfirmed lease-stop retention, legacy lease cutover and alert evaluation.
- USD is an admission ceiling over reported usage plus holds, not a provider hard spend cap; reported spend may lag and an estimate is not a spend ceiling.
- Unknown usage cost is a blocker and is never treated as zero or free headroom.
- Storage ownership counts only objects recorded in quota_storage_objects; pre-existing R2 objects are not retroactively attributed. Disposable staging seeds quota_storage_objects/container_minute_intervals/quota_usage_daily rows and verifies the product projection before admission.
- External alert delivery is evaluation-only here and remains an explicit gap.

## Residuals
- Deployed receipts still require user-approved staging; offline fakes do not create a deployed receipt.
- Deployed staging checks source-checkpoint write refusal validation through real admission preflight after seeding quota_storage_objects; the warm quiescent source-checkpoint route requires a bound repository and is covered by product tests plus offline seams.
- lease_stop_failed_retained and failclosed.lease_cutover record explicit deployed residuals because disposable staging has no approved fault-injection seam; no production test backdoor was added.
- quota.storage_rejected and quota.lease.stop_failed alert aliases are evaluated by offline/product tests; staging observes the self-triggered quota.rejected and quota.unavailable alerts.
- Alert channel delivery and real renewal-job timing for confirmed stop remain staging follow-ups.
