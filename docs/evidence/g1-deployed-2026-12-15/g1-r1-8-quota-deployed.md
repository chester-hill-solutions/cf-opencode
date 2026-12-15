# G1 qualification receipt — r1-8-quota

- Schema: g1-qualification/v1
- Run: g1q-1215aq
- Generated: 2026-12-15T22:38:04.824Z
- Commit: 356b344b1ca01f20e4250476c4ff2f00260b78e1
- Images: base registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-base@sha256:3d0e849d2d4549ef232dcd8f6ea8c5071f4e377628efa1d71e8ed5f83008096d; evented registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-evented@sha256:3d0e849d2d4549ef232dcd8f6ea8c5071f4e377628efa1d71e8ed5f83008096d
- Profile: custom-1cpu-2gib
- Environment: g1q-1215aq (g1q-1215aq-worker.chester-hill-solutions.workers.dev), tenancy strict
- Migrations: 0001_tenancy.sql, 0002_auth_identity.sql, 0003_work_run_transfers.sql, 0004_api_keys.sql, 0005_tenancy_quota.sql, 0006_quota_integration.sql
- Checks: 8/8 passed
- Cleanup confirmed: true

| Check | Expected | Observed | Pass |
|---|---|---|---|
| r1-8.caps.agent_scope | 429 quota_exceeded containers scope=agent | status=429; code=quota_exceeded; limit=containers; scope=agent; used=1; max=1; retryAfterPresent=true | true |
| r1-8.admission.no_turn_or_hold | no turn and zero USD hold after refusal | status=200; noTurnCreated=true; noHoldCreated=true | true |
| r1-8.caps.tenant_scope | 429 quota_exceeded containers scope=tenant | status=429; code=quota_exceeded; limit=containers; scope=tenant; used=2; max=2; retryAfterPresent=true | true |
| r1-8.caps.account_scope | 429 quota_exceeded containers scope=account | status=429; code=quota_exceeded; limit=containers; scope=account; used=2; max=2; retryAfterPresent=true | true |
| r1-8.limits.projection | 200 limits/usage projections with named dimensions | status=200; limitsPresent=true; usageLimitsPresent=true; projectionMatches=true; count=3 | true |
| r1-8.failclosed.missing_policy | 503 quota_unavailable on admission/limits, no lease | status=503; code=quota_unavailable; failedClosed=true; leaseCount=0 | true |
| r1-8.queue.blocked | 202 queued then blocked state persisted | status=200; queuedStatus=202; blockedCode=quota_exceeded; blockedLimit=containers; blockedScope=tenant; blockedState=blocked; blockedVisible=true; persisted=true; queueDepth=1 | true |
| r1-8.lease.renewal_stop | confirmed stop, lease released, hold retained | status=200; blockedCode=quota_exceeded; blockedLimit=containers; blockedScope=tenant; blockedState=stopped; leaseReleased=true; leaseRetained=false; holdRetained=true; stopConfirmed=true | true |

## Limitations
- Quota USD is an admission ceiling over reported usage plus holds, not a provider hard spend cap; reported spend may lag and an estimate is not a spend ceiling.
- Cap refusal uses staging D1 lease rows for deterministic occupancy without starting extra containers.
- Storage byte/object write refusal, container-minute metering, alerts delivery and unconfirmed lease-stop retry paths are documented follow-ups.
- Lease renewal stop waits for the real renewal job via the injectable timing seam; staging polling can take up to the lease half-life.

## Residuals
- Deployed receipts still require user-approved staging; offline tests do not create a deployed receipt.
- External alert delivery is not qualified by this offline core slice.
