# G1 qualification receipt — r1-9-core

- Schema: g1-qualification/v1
- Run: g1q-1215aq
- Generated: 2026-12-15T22:38:04.819Z
- Commit: 356b344b1ca01f20e4250476c4ff2f00260b78e1
- Images: base registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-base@sha256:3d0e849d2d4549ef232dcd8f6ea8c5071f4e377628efa1d71e8ed5f83008096d; evented registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-evented@sha256:3d0e849d2d4549ef232dcd8f6ea8c5071f4e377628efa1d71e8ed5f83008096d
- Profile: custom-1cpu-2gib
- Environment: g1q-1215aq (g1q-1215aq-worker.chester-hill-solutions.workers.dev), tenancy strict
- Migrations: 0001_tenancy.sql, 0002_auth_identity.sql, 0003_work_run_transfers.sql, 0004_api_keys.sql, 0005_tenancy_quota.sql, 0006_quota_integration.sql
- Checks: 27/27 passed
- Cleanup confirmed: true

| Check | Expected | Observed | Pass |
|---|---|---|---|
| r1-9.identity.malformed_bearer | 401 invalid_api_key | status=401; code=invalid_api_key | true |
| r1-9.identity.unknown_key | 401 unknown | status=401; code=unknown | true |
| r1-9.identity.operator_token_not_allowed | 403 operator_token_not_allowed | status=403; code=operator_token_not_allowed | true |
| r1-9.identity.revoked_key | 200 revoke then 401 revoked | status=401; code=revoked; count=1 | true |
| r1-9.identity.scope_cross_tenant | 403 conversation_scope_denied | status=403; code=conversation_scope_denied; foreignDenied=true | true |
| r1-9.identity.scope_sibling_agent | 403 conversation_scope_denied | status=403; code=conversation_scope_denied; foreignDenied=true | true |
| r1-9.identity.scope_legacy_key | 403 conversation_key_not_tenant_scoped | status=403; code=conversation_key_not_tenant_scoped; foreignDenied=true | true |
| r1-9.identity.positive_control | 200 | status=200; code= | true |
| r1-9.identity.channel_scope | own 200; cross 403 | status=403; code=conversation_scope_denied; positiveControl=true; count=2 | true |
| r1-9.state.cross_tenant_reads | 403 conversation_scope_denied x routes | status=403; code=conversation_scope_denied; deniedCount=6; count=6; deniedAll=true; foreignDenied=true | true |
| r1-9.state.nonexistent_foreign | 403 conversation_scope_denied same as foreign | status=403; code=conversation_scope_denied; foreignDenied=true | true |
| r1-9.state.positive_control | 200 own reads | status=200; positiveControl=true | true |
| r1-9.state.listing_scoped | 200 lists only own tenant/agent conversations | status=200; listingOwnOnly=true; count=2 | true |
| r1-9.state.preferences_scoped | own 200; pinned agent sibling query denied or ignored; foreign tenant 403 | status=403; code=conversation_scope_denied; preferencesScoped=true; foreignDenied=true | true |
| r1-9.state.usage_scoped | own usage+limits 200; cross 403 | status=403; code=conversation_scope_denied; usageLimitsPresent=true; usageScoped=true | true |
| r1-9.state.operator_routes_scoped | operator_required 403; tenants 401 | status=403; code=operator_required; count=2 | true |
| r1-9.interactions.cross_tenant_question | 403 conversation_scope_denied | status=403; code=conversation_scope_denied; foreignDenied=true | true |
| r1-9.interactions.cross_tenant_permission | 403 conversation_scope_denied | status=403; code=conversation_scope_denied; foreignDenied=true | true |
| r1-9.interactions.cross_tenant_cancel | 403 conversation_scope_denied | status=403; code=conversation_scope_denied; foreignDenied=true | true |
| r1-9.interactions.cross_tenant_steer | 403 conversation_scope_denied | status=403; code=conversation_scope_denied; foreignDenied=true | true |
| r1-9.interactions.cross_tenant_interrupt | 403 conversation_scope_denied | status=403; code=conversation_scope_denied; foreignDenied=true | true |
| r1-9.interactions.cross_tenant_delete | 403 conversation_scope_denied | status=403; code=conversation_scope_denied; foreignDenied=true | true |
| r1-9.revocation.immediate_denied | 401 revoked across reads/writes/listings | status=401; code=revoked; deniedCount=16; count=16; foreignDenied=true | true |
| r1-9.revocation.sse_closed | sse api_key_revoked <= 3000ms, zero post-revocation events | status=200; terminalFrame=api_key_revoked; latencyMs=1021; eventsAfterRevocation=0 | true |
| r1-9.revocation.operator_truth | operator limits/leases remain readable | status=200; limitsReadable=true; leaseCount=0 | true |
| r1-9.quota.cross_tenant_containment | 429 containers tenant; B unaffected | status=429; code=quota_exceeded; limit=containers; scope=tenant; used=1; max=1; foreignDenied=true | true |
| r1-9.quota.missing_policy_fail_closed | 503 quota_unavailable then policy restored | status=503; code=quota_unavailable; failedClosed=true | true |

## Limitations
- Core R1-9 suite covers identity, state, interactions, revocation SSE and quota HTTP seams.
- Storage/seed/checkpoint/operator browser/MCP rows remain separate configured suites.
- D1 fault/timeout and missing-TENANCY variants require a separate disposable deployment snapshot.
- Quota cap refusal uses staging D1 lease rows for deterministic occupancy without extra containers.

## Residuals
- Deployed receipts still require user-approved staging; offline tests do not create a deployed receipt.
- Lease renewal stop is covered by the R1-8 suite via an injectable timing seam.
- The OpenCode self-approval residual remains excluded from approval-boundary claims.
