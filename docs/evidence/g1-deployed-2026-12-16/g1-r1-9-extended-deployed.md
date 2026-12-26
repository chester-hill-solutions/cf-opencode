# G1 qualification receipt — r1-9-extended

- Schema: g1-qualification/v1
- Run: g1q-1216r19x
- Generated: 2026-12-16T00:47:36.539Z
- Commit: 0998a8ed8953e9a7551498ca31088e8484adeb58
- Images: base registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-base@sha256:e29aeccb32d8437cbf89dfad70698cd7dd5a55a658779f11e765f3b3cdce6ef2; evented registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-evented@sha256:e29aeccb32d8437cbf89dfad70698cd7dd5a55a658779f11e765f3b3cdce6ef2
- Profile: custom-1cpu-2gib
- Environment: g1q-1216r19x (g1q-1216r19x-worker.chester-hill-solutions.workers.dev), tenancy strict
- Migrations: 0001_tenancy.sql, 0002_auth_identity.sql, 0003_work_run_transfers.sql, 0004_api_keys.sql, 0005_tenancy_quota.sql, 0006_quota_integration.sql
- Checks: 7/7 passed
- Cleanup confirmed: true

| Check | Expected | Observed | Pass |
|---|---|---|---|
| r1-9.storage.preferences_scoped | own agent marker persists; sibling/foreign denied or ignored | status=403; code=conversation_scope_denied; preferencesScoped=true; foreignDenied=true; positiveControl=true; expected=own agent marker persists; sibling/foreign denied or ignored under real preferences route | true |
| r1-9.storage.vault_operator_allowlist | operator vault write narrow allowlist; tenant/agent path denied | status=401; code=unauthorized; vaultScoped=true; plaintextSecretAbsent=true; foreignDenied=true; positiveControl=true; expected=operator write accepts only allowlisted key for default agent; tenant/agent path and read denied; residual=per-agent vault read/list isolation is not exposed by the narrow operator route; local matrix covers Settings DO | true |
| r1-9.storage.provider_surface_boundary | provider route requires browser session; CSRF/malformed refused; ciphertext-at-rest residual | status=400; code=; foreignDenied=true; csrfDenied=true; secretsAbsent=true; providerCiphertextOnly=false; positiveControl=true; expected=provider route requires an owner browser session and refuses CSRF/malformed input; ciphertext-at-rest is residual; residual=provider connection ciphertext-at-rest and per-agent isolation are not observable through HTTP; local matrix covers AgentProviderStore | true |
| r1-9.checkpoints.prefix_ownership | foreign source-checkpoint routes refused before read; R2 prefix unchanged | status=403; code=conversation_scope_denied; checkpointOwned=true; checkpointScoped=true; foreignPrefixDenied=true; foreignDenied=true; checkpointOwnedBeforeRead=true; r2ListingOwnOnly=true; positiveControl=true; expected=foreign source-checkpoint routes denied before DO/R2; R2 prefix stable under probe; residual=live source-checkpoint capture requires a prepared bound workspace and container runtime | true |
| r1-9.workspace.repository_scoped | separate repository bindings and foreign denial | status=403; code=conversation_scope_denied; workspaceScoped=true; workspaceBindingSeparate=true; foreignDenied=true; positiveControl=true | true |
| r1-9.operator.browser_session_boundary | browser session tenant scope, CSRF, origin and revocation | status=403; code=; browserBoundaryHeld=true; csrfDenied=true; sessionRevoked=true; agentSwitchDenied=true; ownReadOk=true; originRejected=true; foreignDenied=true; secretsAbsent=true; positiveControl=true | true |
| r1-9.mcp.principal_isolation | MCP auth/scope/capability isolation and no credential leak | status=200; code=; mcpPrincipalScoped=true; mcpAbsentDenied=true; mcpOperatorDenied=true; mcpForeignDenied=true; mcpRevokedDenied=true; mcpIsolationHeld=true; mcpSecretAbsent=true; positiveControl=true; expected=tools/list authenticated with MCP enabled; own questions works; foreign/revoked/capability denied | true |

## Limitations
- R1-9 extended suite uses real product routes for preferences, operator vault allowlist, provider surface boundary, source-checkpoint prefix denial, workspace repository bindings, browser-session boundaries and MCP principal isolation.
- R2 probes are read-only over the injected staging CLI contract; checkpoint prefix ownership fails closed when the probe is absent.
- D1 table-fault, missing-TENANCY and resolver-outage probes were not run on this target; they require an injectable fault seam or a separate disposable deployment variant.
- Provider ciphertext-at-rest, account-seed prefix isolation, live source-checkpoint capture and deployed resolver outages are explicit residuals, not claimed as deployed passes.

## Residuals
- Provider connection ciphertext-at-rest and per-agent account isolation are not observable through the product HTTP provider route used here; local R1-9 matrix tests cover AgentProviderStore ciphertext. No provider operator route or paid provider call is used.
- Per-agent account-seed write/read/injection has no product HTTP surface in this candidate (onboarding snapshot writes only the legacy default key and needs a connected runtime); deployed seed prefix isolation remains residual and is covered locally by R1-9 matrix tests.
- Deployed resolver outage probes (absent/missing/errored D1, bindings, Slack/team state) require a separate disposable deployment or injected fault seam; local R1-9 matrix tests cover fail-closed 503 behavior.
- Live source-checkpoint creation/restore needs a prepared bound repository workspace and container runtime; this suite verifies foreign-route refusal and R2 prefix stability without creating a checkpoint.
- D1 table-fault and missing-TENANCY fault variants require an injectable platform fault seam or a separate disposable deployment variant; not exercised on this deployed target.
