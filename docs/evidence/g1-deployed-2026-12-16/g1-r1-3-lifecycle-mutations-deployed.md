# G1 qualification receipt — r1-3-lifecycle-mutations

- Schema: g1-qualification/v1
- Run: g1q-1216r13w
- Generated: 2026-12-16T05:15:16.755Z
- Commit: a5702f234b9a1dd34c7cacec7600f6e8373a0dd3
- Images: base registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-base@sha256:b444bc4525241aca881db1c7fd47e775554d0b4901f4edde3883321dc0760abe; evented registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-evented@sha256:b444bc4525241aca881db1c7fd47e775554d0b4901f4edde3883321dc0760abe
- Profile: custom-1cpu-2gib
- Environment: g1q-1216r13w (g1q-1216r13w-worker.chester-hill-solutions.workers.dev), tenancy strict
- Migrations: 0001_tenancy.sql, 0002_auth_identity.sql, 0003_work_run_transfers.sql, 0004_api_keys.sql, 0005_tenancy_quota.sql, 0006_quota_integration.sql
- Checks: 8/8 passed
- Cleanup confirmed: true

| Check | Expected | Observed | Pass |
|---|---|---|---|
| r1-3.mutation.start_isolation | cold conversation starts one container/runtime generation | status=200; code=; runtimeGenerationPresent=true; containerRunning=true; leaseCount=1; startMode=image; sessionID=present; restored=false; secretsAbsent=true | true |
| r1-3.mutation.active_inspection | active turn inspection and passive recovery stable | status=200; code=; activeTurnID=turn_f82a32fd-9f1b-4fa7-9228-6b4ca00e3ec1; phase=running; sessionID=present; accountingState=held; cancellationRequested=false; cancellationObservedStop=false; cancellationSettled=false; runtimeGenerationPresent=true; recoveryStable=true; actionsPresent=true; restored=false; secretsAbsent=true | true |
| r1-3.mutation.recycle_restart | recycle records checkpoint, restarts same session/turn history | status=500; code=; recycled=true; startModeBefore=image; startModeAfter=image; restoredAfterRestart=false; restored=false; sameSession=true; sameTurnHistory=true; turnHistoryPreserved=true; checkpointBefore=1797397986105; checkpointAfter=1797397986105; checkpointAdvanced=true; runtimeGenerationPresent=true; turnCount=2; checkpointPending=false; secretsAbsent=true | true |
| r1-3.mutation.cold_restore | snapshot invalidate then restart restores from image+R2 checkpoint | status=500; code=; snapshotInvalidated=true; coldRestoreObserved=true; startModeBefore=image; startModeAfter=image; restoredAfterRestart=false; restored=false; sameSession=true; sameTurnHistory=true; turnHistoryPreserved=true; checkpointAdvanced=true; checkpointBefore=1797397999783; checkpointAfter=1797397999783; runtimeGenerationPresent=true; checkpointPending=false; secretsAbsent=true | true |
| r1-3.mutation.idle_close | idle close stops container, preserves checkpoint, releases lease after stop | status=200; code=; idleClosed=true; leaseReleasedAfterStop=true; leaseReleased=true; checkpointAdvanced=true; checkpointBefore=1797398026043; checkpointAfter=1797398056930; sameSession=true; sameTurnHistory=true; restoredSameSession=true; leaseBefore=true; startModeAfter=image; stopConfirmed=true; checkpointPending=false; secretsAbsent=true | true |
| r1-3.mutation.concurrent_states | two tenants run concurrently with distinct generations/sessions | status=200; code=; runtimeGenerationPresent=true; containerRunning=true; sameSession=false; activeTurnID=turn_505d660c-8943-4af2-b13c-8ef664ed95dd; phase=running; queueDepth=0; turnCount=2; secretsAbsent=true | true |
| r1-3.mutation.missing_checkpoint_visible | missing checkpoint fails restore visibly without state loss | status=202; code=; checkpointScoped=true; missingCheckpointVisible=true; failVisible=true; noStateLoss=true; sameTurnHistory=true; checkpointPending=false; sameSession=true; restored=false | true |
| r1-3.mutation.lease_renewal | lease renewal extends expiry once per renewal seam | status=200; code=; leaseRenewed=true; expiryExtended=true; leaseReleased=false; leaseRetained=true; leaseBefore=true | true |

## Limitations
- R1-3 mutation suite exercises start, active inspection, recycle/restart, snapshot invalidation cold restore, idle close, lease renewal, concurrent tenant states and missing-checkpoint restore failure.
- Deployed staging settles lifecycle turns with the G1-C zero-inference synthetic model fixture (G1C_COMPLETE); active-turn checks hold on the synthetic permission prompt (G1C_QUESTION). Turn session/recovery fields come from /turns and /turns/:id.
- Missing checkpoint deletes only run-scoped R2 checkpoint archives after a real recycle capture; deployed restore failure is visible on the queued admission error, while offline fakes emulate the recycle refusal.
- IDLE_CLOSE_SECONDS=30 is the approved staging divergence; production 300s timing remains an unmeasured residual.

## Residuals
- Deployed receipts still require user-approved staging; offline fakes do not create a deployed receipt.
- Real production idle-close timing (IDLE_CLOSE_SECONDS=300) and real renewal job timing remain staging measurements.
- Checkpoint capture with unchanged fingerprints is an idempotent record, so checkpointAt may stay equal; image snapshot invalidation usually observes an already absent handle and falls back from image+R2.
