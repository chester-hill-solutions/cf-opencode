# R1-5 tenancy cutover runbook

**Legacy deployments only.** The [December 12 deployment check](../evidence/production-readiness-2026-12-12.md)
found strict mode active. It did not establish a historical backfill receipt.
Do not reopen the migration window on an already strict deployment as part
of a routine release.

The [roadmap](../roadmap.md) owns scheduling
and the G1 gate. This runbook moves one deployment from the pre-tenancy scope to
the default agent and then turns strict tenancy on. It is a one-time, reversible
procedure for the default tenant/agent mapping only.

- Backfill tool: `scripts/tenancy-backfill.ts`
- Regression coverage: `test/tenancy-backfill.test.ts`
- Policy: explicit backfill, verify, then hard fail (strict mode). There is no
  automatic fallback to the legacy scope after the cut.

## What moves, what stays

| Data | Treatment |
|---|---|
| Legacy `global` Settings DO, non-vault keys | **Copied** to `tenant:default:agent:default`: settings record, usage ledger and holds, reservations and receipts, conversation registry, memory, leases, metrics, alerts, OAuth state, check-collector owner. |
| Legacy vault secrets (workspace `default`) | **Re-encrypted** into the agent vault workspace (`default:default`) through the vault routes. Ciphertext is workspace-bound, so it cannot be copied as raw storage. |
| `account/state.tar.gz` (R2) | **Copied** to `tenants/default/agents/default/account/state.tar.gz`, with its `contentType` and encryption metadata. |
| Legacy `global` DO (including its vault records) | **Retained, untouched.** Unreadable from the agent scope after the cut; still readable in explicit legacy mode. |
| Legacy `account/state.tar.gz` | **Retained, untouched.** |
| Conversation DO state under legacy keys | **Not migrated.** A bound channel now addresses a namespaced conversation, so an old thread starts a fresh DO with no history. The legacy DO is retained for rollback. |
| R2 checkpoint prefixes `workspaces/<uuid>/` | **Not migrated.** Out of scope for this cut; checkpoint keys are per conversation and legacy conversations are not re-addressed. |

Backfill leaves the legacy scope intact. Changing the mode alone keeps
bound channels on the target scope. See [rollback](#5-rollback).

## 1. Provision bindings and identity

Run from the checkout at the cutover revision, with an authenticated `cf`
profile for the target account and `DEPLOYMENT_URL`, `OPERATOR_TOKEN`,
`SLACK_TEAM_ID` and `SLACK_CHANNEL_ID` exported. The D1 binding and database
already exist on this revision (`wrangler.jsonc`, `migrations/0001_tenancy.sql`);
this step proves the deployed database and creates the default identity rows.
Take the database id from `wrangler.jsonc` (`d1_databases[0].database_id`)
rather than trusting the literal below if it has changed.

```sh
# The binding is deployed and the tenancy schema is present (three tables).
cf d1 query 7023d3e6-4a0d-4329-9bf9-c406f8d84fd2 \
  --sql "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('tenants','agents','channel_bindings') ORDER BY name"
# Expect tenants, agents, channel_bindings.

# Default tenant (idempotent: the same row returns created:false).
curl -sS -X POST "$DEPLOYMENT_URL/api/tenants" \
  -H "authorization: Bearer $OPERATOR_TOKEN" -H 'content-type: application/json' \
  -d '{"id":"default","slackTeamID":"'"$SLACK_TEAM_ID"'","name":"Default"}' | jq .

# Default agent in that tenant.
curl -sS -X POST "$DEPLOYMENT_URL/api/agents" \
  -H "authorization: Bearer $OPERATOR_TOKEN" -H 'content-type: application/json' \
  -d '{"id":"default","tenantID":"default","name":"Default agent"}' | jq .

# Bind every production Slack channel that should keep working to that agent.
curl -sS -X PUT "$DEPLOYMENT_URL/api/agents/default/channels" \
  -H "authorization: Bearer $OPERATOR_TOKEN" -H 'content-type: application/json' \
  -d '{"channelID":"'"$SLACK_CHANNEL_ID"'"}' | jq .
```

What this proves: the resolver can answer `(team, channel) -> {default, default}`,
so strict mode has a binding to resolve. Re-run each `GET` to confirm:

```sh
curl -sS "$DEPLOYMENT_URL/api/tenants" -H "authorization: Bearer $OPERATOR_TOKEN" \
  | jq -e '.tenants | map(.id) | index("default") != null'
curl -sS "$DEPLOYMENT_URL/api/agents?tenantID=default" -H "authorization: Bearer $OPERATOR_TOKEN" \
  | jq -e '.agents | map(.id) | index("default") != null'
curl -sS "$DEPLOYMENT_URL/api/agents/default/channels" -H "authorization: Bearer $OPERATOR_TOKEN" \
  | jq -e '.channels | length > 0'
```

Do not continue while any of these is false.

## 2. Backfill (dry-run, then apply)

### Open the migration window

`TENANCY_MODE=legacy` is the explicit backfill window, not an error fallback:
unbound and un-namespaced conversations keep working while both scopes are
compared and copied. If the deployment is already strict, set it to
`"legacy"` and deploy first. Record the value so section 4 closes the same
window it opened.

```sh
grep -n '"TENANCY_MODE"' wrangler.jsonc   # "legacy" for the window
# Wait for Workers Builds to deploy the reviewed configuration change.
curl -fsS -H "authorization: Bearer $OPERATOR_TOKEN" "$DEPLOYMENT_URL/api/health" |
  jq -e '.ok == true and .checks.identity.ok == true'
```

Check the serving version's `TENANCY_MODE` in Workers Builds before proceeding.
The readiness response checks dependencies and does not report the active mode.

### Quiesce

Stop new Slack traffic and wait for work to drain. The backfill copies holds and
leases faithfully, but a cutover should still start from a quiet system.

```sh
curl -sS "$DEPLOYMENT_URL/api/leases" -H "authorization: Bearer $OPERATOR_TOKEN" | jq -e '.active == []'
# /api/usage is a tenant route: use a tenant key with usage:read minted under
# /api/tenants/default/keys (see api-keys.md); OPERATOR_TOKEN is refused there.
curl -sS "$DEPLOYMENT_URL/api/usage"  -H "authorization: Bearer $TENANT_USAGE_KEY" | jq -e '.reservedUSD == 0'
```

What this proves: no container lease and no held reservation is active, so no
turn is mid-flight while the two Settings scopes are compared and copied.

### Start the operator session

The backfill needs raw Settings storage, which only runs inside the Durable
Object. The temporary entrypoint in `scripts/tenancy-backfill.ts` adds that route
while delegating everything else to the ordinary Worker. Run it as a preview -
never as the serving deployment:

```sh
sed 's#"main": "src/index.ts"#"main": "./scripts/tenancy-backfill.ts"#' \
  wrangler.jsonc > .wrangler/tenancy-backfill.wrangler.jsonc
grep -n 'tenancy-backfill' .wrangler/tenancy-backfill.wrangler.jsonc   # must print the main line
cf dev --remote --config .wrangler/tenancy-backfill.wrangler.jsonc
```

In a second shell:

```sh
export BACKFILL_URL=http://localhost:8787
backfill() {
  body="${1:-}"
  if [ -z "$body" ]; then body='{}'; fi
  curl -sS -X POST "$BACKFILL_URL/tenancy/backfill" \
    -H "authorization: Bearer $OPERATOR_TOKEN" -H 'content-type: application/json' \
    -d "$body"
}
```

Prove the preview reaches the real namespace before trusting it: the dry-run
must report a non-zero `settings.sourceEntries` (or an explicitly empty legacy
scope) and the real seed state.

### Dry-run (default, writes nothing)

```sh
backfill | tee /tmp/tenancy-backfill-dry-run.json | jq .
jq -e '(.settings.conflicts == []) and (.settings.targetOnly == []) and
       (.vault.conflicts == []) and (.vault.targetOnly == []) and
       (.seed.conflicts == [])' /tmp/tenancy-backfill-dry-run.json
```

What this proves: both scopes were read; every planned entry, secret and seed
object is either absent on the target (a copy) or already identical; nothing
conflicts. `apply` is false and no write occurred.

### Apply (explicit)

```sh
backfill '{"apply":true}' | tee /tmp/tenancy-backfill-apply.json | jq .
jq -e '(.refused == false) and .settings.verified and .vault.verified and
       ((.seed.verified == true) or (.seed.target == "identical") or (.seed.source == "missing"))' /tmp/tenancy-backfill-apply.json
```

What this proves: each surface is atomic on its own. The Settings copy commits
in one Durable Object transaction and is read back before commit; vault writes
are compensated by deleting exactly the secrets this run created; the seed is
hashed back and deleted if it does not match. It is **not** one cross-surface
transaction: if Settings commits and a later vault or seed step fails, the
Settings copy can remain. The whole run is idempotent, so fix the named failure
and re-run section 2 - identical entries are no-ops and differing entries
refuse.

## 3. Verify

```sh
backfill | tee /tmp/tenancy-backfill-verify.json | jq .
jq -e '(.settings.copies == []) and (.vault.copies == []) and
       (.settings.conflicts == []) and (.vault.conflicts == []) and
       ((.seed.target == "identical") or (.seed.source == "missing"))' /tmp/tenancy-backfill-verify.json
```

What this proves: a second pass has nothing left to copy - the target is
byte-identical to the source for every migrated surface, which is the
idempotency check.

End-to-end check before the strict flip: start one turn from a bound Slack
channel in the migration window (`TENANCY_MODE=legacy`). A binding namespaces
the conversation in either mode, so a successful turn proves the copied
settings and account seed are readable from the agent scope. Do not continue if
it fails.

Independent seed check (the two objects must hash the same):

```sh
cf r2 objects get "account/state.tar.gz" --bucket-name cf-opencode-checkpoints | shasum -a 256
cf r2 objects get "tenants/default/agents/default/account/state.tar.gz" --bucket-name cf-opencode-checkpoints | shasum -a 256
```

Record the commit, the three report files, the two hashes and the operator.
Stop the preview session (`Ctrl-C`) before continuing.

## 4. Flip to strict

Close the migration window: set `TENANCY_MODE` back to `"strict"` in
`wrangler.jsonc` and deploy. This is the step that turns a missing, unknown,
invalid or unavailable binding into a closed refusal instead of a fallback.

```sh
grep -n '"TENANCY_MODE"' wrangler.jsonc    # must be "strict"
# Wait for Workers Builds to deploy the reviewed configuration change.
curl -fsS -H "authorization: Bearer $OPERATOR_TOKEN" "$DEPLOYMENT_URL/api/health" |
  jq -e '.ok == true and .checks.identity.ok == true'
```

Then exercise one bound channel in Slack (a mention in a bound channel starts a
turn) and one unbound channel (it must be refused, not answered from the legacy
scope). What this proves: `tenancyMode()` resolves strict; a bound channel works;
an unbound channel fails closed with no fallback. Watch the Worker log for
`tenancy.unbound` and the absence of `tenancy.legacy_mode`.

## 5. Rollback

Changing the mode affects unbound channels. Existing channel bindings
continue to route to their agents. Inventory and reconcile those bindings
before treating legacy settings as authoritative.

```sh
# Set TENANCY_MODE to "legacy" in wrangler.jsonc, then:
# Wait for Workers Builds to deploy the reviewed configuration change.
curl -fsS -H "authorization: Bearer $OPERATOR_TOKEN" "$DEPLOYMENT_URL/api/health" |
  jq -e '.ok == true and .checks.identity.ok == true'
```

Then repeat the Slack check: a thread in a previously working channel answers
again. What this proves: unbound and un-namespaced keys are back on the legacy
scope, which the backfill never modified. The Worker log shows
`tenancy.legacy_mode` / `tenancy.unbound_legacy`.

Rollback consequences, stated up front:

- Writes made to the target scope stay in the target DO. Bound channels keep
  using that scope. Unbound channels do not receive its later writes.
- Do not delete the target DO, the copied seed or the legacy objects. A retry
  after a fix is safe: identical entries are a no-op and differing entries refuse.
- If the backfill was interrupted, read the last report, fix the named failure,
  and re-run from section 2. Each surface is atomic on its own, not one
  cross-surface transaction: a committed Settings copy may already exist while
  vault or seed is still pending. Re-running is safe and idempotent (identical
  entries are no-ops, differing entries refuse), so it finishes the job instead
  of duplicating it.

## 6. Issue tenant API keys

Operator-admin provisioning above uses `OPERATOR_TOKEN`. Tenant API, CLI and MCP
callers must use per-tenant hashed API keys instead of the retired shared
`API_TOKEN`/`MCP_TOKEN`; follow the [tenant API key runbook](api-keys.md) to
mint, rotate and revoke keys and to migrate callers before deploying the
enforcing Worker.

## Stop conditions

Stop and escalate to a decision brief when:

- any report names a conflict, an unreadable secret or a seed mismatch;
- the preview session cannot reach the real namespace (zero source entries on a
  non-empty deployment, or unexpected seed state);
- the tenant/agent mapping would need to be anything other than
  `tenant:default:agent:default`;
- the procedure would need to delete legacy data.

## What this does not do

- It does not migrate conversation DO state or R2 checkpoint prefixes.
  Existing R2 objects are inventoried for quota storage ownership separately by
  the R1-8c tool in the [tenant quotas runbook](tenancy-quota.md); that tool
  only attributes known objects and never deletes or renames R2 objects.
- It does not enable or configure quota policies; drain active leases before
  the R1-8 lease-authority cutover and follow the
  [tenant quotas runbook](tenancy-quota.md). Per-tenant API keys are issued with
  the [API key runbook](api-keys.md).
- It does not close G1: the cross-tenant matrix (R1-9) and the egress boundary
  (R1-7) still own that gate.
