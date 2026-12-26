# G1 qualification receipt — r1-3-lifecycle

- Schema: g1-qualification/v1
- Run: g1q-1215aq
- Generated: 2026-12-15T22:38:04.824Z
- Commit: 356b344b1ca01f20e4250476c4ff2f00260b78e1
- Images: base registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-base@sha256:3d0e849d2d4549ef232dcd8f6ea8c5071f4e377628efa1d71e8ed5f83008096d; evented registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-evented@sha256:3d0e849d2d4549ef232dcd8f6ea8c5071f4e377628efa1d71e8ed5f83008096d
- Profile: custom-1cpu-2gib
- Environment: g1q-1215aq (g1q-1215aq-worker.chester-hill-solutions.workers.dev), tenancy strict
- Migrations: 0001_tenancy.sql, 0002_auth_identity.sql, 0003_work_run_transfers.sql, 0004_api_keys.sql, 0005_tenancy_quota.sql, 0006_quota_integration.sql
- Checks: 6/6 passed
- Cleanup confirmed: true

| Check | Expected | Observed | Pass |
|---|---|---|---|
| r1-3.conversation.turns_list | 200 turns list with lifecycle fields, no secrets | status=200; phase=running; queueDepth=0; activeTurnID=turn_295eba5c-c13d-4205-9f9d-dcb0c1593825; checkpointAt=absent; secretsAbsent=true; turnCount=1 | true |
| r1-3.turn.status_readable | 200 status with generation/recovery/accounting/cancellation | status=200; runtimeGenerationPresent=true; available=false; restored=false; accountingState=held; cancellationRequested=false; cancellationObservedStop=false; cancellationSettled=false; secretsAbsent=true | true |
| r1-3.recovery.passive_read | operator recovery snapshot stable and passive | status=200; snapshotID=b49fd2b6c872d5c97edbfb19655fe53eab99cd9e31a158bc9f60fb5b524e8982; actionsPresent=true; recoveryStable=true; secretsAbsent=true | true |
| r1-3.debug.readable | operator debug inspection fields, no secrets | status=200; runtimeGenerationPresent=true; startMode=image; snapshot=false; containerRunning=true; streamState=opened; secretsAbsent=true | true |
| r1-3.runtime.inspection_isolated | A1/B1 debug readable with distinct generations | status=200; runtimeGenerationPresent=true; secretsAbsent=true; present=true; count=2 | true |
| r1-3.inspection.operator_views | operator leases/limits readable and scoped to fixture | status=200; leaseCount=1; leasesExpectedOnly=true; limitsPresent=true; secretsAbsent=true | true |

## Limitations
- R1-3 slice starts a dedicated fixture conversation, then performs public/operator lifecycle inspection reads only.
- Container start/recycle, idle close, image+R2 cold restore and lease renewal lifecycle mutations remain follow-up scenarios.
- Inspection reads assert absence of generated secrets/markers but are not a full content audit of arbitrary runtime state.

## Residuals
- Deployed receipts still require user-approved staging; offline tests do not create a deployed receipt.
- Active-turn and restore timestamps require the staged single-conversation lifecycle scenario.
