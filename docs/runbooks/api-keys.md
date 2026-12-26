# Tenant API key issuance and migration (R1-6b)

This is the operator runbook for the hard cut from shared `API_TOKEN`/`MCP_TOKEN`
bearers to per-tenant hashed API keys. The schema is
`migrations/0004_api_keys.sql`; request resolution lives in
`src/api-keys.ts`, scope/capability checks in `src/api-key-scope.ts`, and
management routes in `src/api-key-routes.ts`.

## Credential boundaries

| Credential | Routes | Notes |
|---|---|---|
| `OPERATOR_TOKEN` | `/api/tenants*`, `/api/agents*`, `/api/health`, `/api/metrics`, `/api/leases`, `/api/limits?tenantID=...`, `/api/alerts*`, global `/api/settings`, explicit operator conversation routes (`/recovery`, `/accounting/*`, `/runtime/upgrade`, `/debug/*`, operator project-setup intent export) and key management | Replaces `API_TOKEN`. Not accepted on any tenant Work/conversation route (`/api/conversations/:key/*`), including unprefixed legacy keys, or `/mcp`. |
| Tenant API key | `/api/conversations/:key/*`, `/api/usage`, `/api/limits`, `/api/models`, `/api/conversations`, `/api/tenants/:tenantID/keys` (tenant-scoped keys with `keys:manage`), and `/mcp` | Format `ska_v1_<kid>_<secret>`. Only the token SHA-256 digest is stored; the plaintext is returned once. `/api/usage` and `/api/limits` require `usage:read`; see [tenant quotas](tenancy-quota.md). |
| Browser session | Work, settings, onboarding as signed-in owner/member | Unchanged; tenant-bound cookie and CSRF. |
| Branch MCP grants | `/mcp/branches` via `BRANCH_MCP_GRANTS` | Separate expiring scoped delegation; not a tenant API key. |

`API_TOKEN`, `MCP_TOKEN`, and the old `MCP_TOKEN ?? API_TOKEN` fallback are
retired. The Worker no longer reads those env names. A missing or unavailable
`TENANCY` D1 binding returns `503` (`api_keys_unavailable`) on tenant bearer
auth; there is no global fallback and no positive authorization cache.

## 1. Apply schema and set the operator credential

Apply `migrations/0004_api_keys.sql` before deploying the enforcing Worker.
The migration is additive (`api_keys` table, indexes, closed capability CHECK).
It does not alter `tenants`, `agents`, or `channel_bindings`.

Set the new operator secret and remove the retired secrets after cutover:

```sh
cf workers secrets update cf-opencode --name OPERATOR_TOKEN --text "$VALUE" --type secret_text
# Retired: remove after the enforcing build is deployed.
# cf workers secrets delete cf-opencode --name API_TOKEN
# cf workers secrets delete cf-opencode --name MCP_TOKEN
```

`/api/health` reports `checks.operatorToken.ok`. Operator-admin checks should
send `Authorization: Bearer $OPERATOR_TOKEN`. Never put `OPERATOR_TOKEN` in a
CLI, Codex, harness, or agent container environment.

## 2. Mint keys before flipping the hard cut

Use the operator token to create keys for every non-browser caller. The
tenant/agent must already exist in D1 and, for channel keys, the Slack channel
must be bound to that agent:

```sh
curl -sS -X POST "$DEPLOYMENT_URL/api/tenants/default/keys" \
  -H "authorization: Bearer $OPERATOR_TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "name": "production CLI",
    "scope": { "kind": "tenant" },
    "capabilities": ["conversations:read", "conversations:submit", "conversations:control", "usage:read"]
  }' | jq .
```

Scopes:

- `tenant` - all namespaced conversations in the tenant.
- `agent` - one agent (`agentID` required; channel fields null).
- `channel` - one agent plus Slack team/channel (`slackTeamID` and `channelID`
  required). The conversation suffix must start with `<channelID>:`
  (covering `<channelID>:<thread>` and `<channelID>:dm`), and the binding must
  still exist and point at the same agent.

Capabilities are a closed vocabulary: `conversations:read`,
`conversations:submit`, `conversations:control`, `settings:write`,
`usage:read`, `keys:manage`. Queue submission requires
`conversations:submit`; steer/interrupt, cancel, answer/permission posts and
control workspace actions require `conversations:control`; reads require
`conversations:read`; configuration writes require `settings:write`;
`/api/usage` requires `usage:read`.

If `capabilities` is omitted the route uses the default read/submit/control/
usage:read set, still subject to the caller's subset limits. The response is
`201 {"apiKey": {...}, "token": "ska_v1_..."}`. `token` is shown exactly once;
store it immediately in the caller's secret store. List, get, rotate and revoke
never return the plaintext or digest. Rotate
(`POST /api/tenants/:tenantID/keys/:keyID/rotate`) creates the replacement and
revokes the old row atomically; `POST .../:keyID/revoke` (or `DELETE .../:keyID`)
sets `revoked_at` and keeps the row for audit. The operator token, a bound
owner session (cookie + CSRF), or a tenant-scoped key with `keys:manage` may
manage keys. A tenant key with `keys:manage` can manage only keys whose scope
and capabilities are a subset of its own; agent/channel keys cannot manage
keys.

## 3. Migrate callers and cut over

Update every caller from the shared bearer to its tenant key:

- CLI: `CF_OPENCODE_URL` + `ABOITEAU_API_KEY=<tenant key>`.
- Codex: `MCP_ENABLED=1`, server URL `/mcp`, `bearer_token_env_var =
  "ABOITEAU_API_KEY"` populated with the tenant key. The key needs the
  capabilities of the tools used and tenant-namespaced conversation keys.
- Harness: branch clients keep `ABOITEAU_BRANCH_TOKEN` and `/mcp/branches`;
  the general `/mcp` endpoint and branch grants are separate credentials.
- Scripts / integrations: replace `API_TOKEN`/`MCP_TOKEN` with a tenant key
  (or `OPERATOR_TOKEN` only for operator-admin routes). The Work project-setup
  CLI (`scripts/workspace-project-setup-work.ts run-work`) uses
  `ABOITEAU_API_KEY` for its tenant routes and `OPERATOR_TOKEN` only for the
  operator-only project-setup intent export.

Every tenant Work conversation key must be tenant-namespaced
(`tenant:<tenantID>:agent:<agentID>:<suffix>`). Unprefixed legacy keys are
refused for tenant API keys, for `/mcp`, and for the operator token on tenant
conversation routes; there is no operator-token compatibility path for them.
The operator token is accepted only on explicit operator conversation suffixes
(`/recovery`, `/accounting/*`, `/runtime/upgrade`, `/debug/*`) and the
operator project-setup intent route. Existing running work is not killed by
revocation; revocation blocks new reads/steers/answers/cancels immediately and
closes open event streams on the next bounded revalidation (about 1 second;
maximum stream lifetime 15 minutes). A running turn still settles normally.

Deploy the enforcing Worker only after keys are distributed. Old callers
using `API_TOKEN` or `MCP_TOKEN` get a typed refusal
(`operator_token_not_allowed` or `invalid_api_key`), not a compatibility
fallback. Rollback is the previous Worker revision plus its still-valid secrets;
there is no dual-credential adapter in the new code.

## 4. Operational checks

- `GET /api/tenants/:tenantID/keys?includeRevoked=true` shows prefix, scope,
  capabilities, timestamps, revocation and throttled `lastUsedAt`; never a
  secret or digest.
- Rotate compromised keys immediately with `rotate` (old key revoked) or
  `revoke`; SSE streams close automatically on revalidation.
- A missing/misconfigured `TENANCY` binding fails closed with `503`; repair D1
  before expecting tenant API/CLI/MCP traffic to resume.
- Local regression coverage: `test/api-key-enforcement.test.ts`,
  `test/mcp.test.ts`, `test/api-keys.test.ts`.

## What this does not do

- It does not issue quotas/limits; see the [tenant quotas runbook](tenancy-quota.md).
- It does not close cross-tenant G1 evidence (R1-9/R1-7).
- It does not migrate legacy conversation DO history or checkpoints; a
  namespaced key addresses namespaced DOs.
