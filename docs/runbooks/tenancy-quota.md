# R1-8 tenant quotas and concurrency lease authority

The tenant/account quota authority is the single source for container leases,
container-minute metering, tenant USD admission headroom, and tenant storage
ownership. Settings Durable Objects only adapt agent-scoped lease calls to D1;
they never store a second lease record.

**Not a billing or provider spend cap.** The USD dimension is an admission
ceiling over reported usage plus outstanding holds. It is not a hard provider
spend limit, and reported spend may lag provider billing. Unknown usage is a
blocker, never free headroom.

## Schema and policy rows

- `migrations/0005_tenancy_quota.sql`: policies, atomic leases, minute intervals.
- `migrations/0006_quota_integration.sql`: per-agent settled usage mirror, usage
  holds keyed by budget reservation ID, and R2 storage ownership rows.

Policies are explicit and fail closed. Required rows for every active tenant:

```sql
INSERT INTO account_quota_policies (id, max_containers, updated_at)
VALUES ('account', 20, unixepoch() * 1000)
ON CONFLICT(id) DO UPDATE SET max_containers = excluded.max_containers, updated_at = excluded.updated_at;

INSERT INTO tenant_quota_policies
  (tenant_id, max_containers, container_minutes_daily, storage_bytes, storage_objects, usage_usd_daily, updated_at)
VALUES ('default', 4, 600, 1073741824, 500, 25.0, unixepoch() * 1000)
ON CONFLICT(tenant_id) DO UPDATE SET
  max_containers = excluded.max_containers,
  container_minutes_daily = excluded.container_minutes_daily,
  storage_bytes = excluded.storage_bytes,
  storage_objects = excluded.storage_objects,
  usage_usd_daily = excluded.usage_usd_daily,
  updated_at = excluded.updated_at;

-- Optional per-agent ceiling; it can never exceed the tenant ceiling.
INSERT INTO agent_quota_policies (agent_id, tenant_id, max_containers, updated_at)
VALUES ('default', 'default', 2, unixepoch() * 1000)
ON CONFLICT(agent_id) DO UPDATE SET max_containers = excluded.max_containers, updated_at = excluded.updated_at;
```

A missing account row, missing tenant row, missing agent/tenant ownership, or a
D1 failure returns `503 quota_unavailable`. Do not operate without policy rows.

## Lease cutover and quiesce

Existing pre-quota deployments stored `lease:<conversation>` keys in each
agent's Settings DO. The new adapter does not read or write those keys as
authority. Before enabling the new revision:

1. Drain work and wait until `GET /api/leases` reports `active: []`.
2. For any agent with old `lease:` keys still unexpired, the Settings adapter
   returns `503 lease_cutover_pending` until those keys expire (at most the
   10-minute lease TTL) or are drained; expired keys are deleted on first use.
   There is no dual-writer window.
3. Deploy the schema and policy rows above, then the Worker revision.

Leases are 10-minute TTLs, refreshed by conversation lease renewal. Expired
leases stop counting toward concurrency immediately (`expires_at <= now`) and
their measured interval is written idempotently by the renewal trigger,
release, or expiry sweep. A running lease renewal re-checks live caps; refusal
stops the container through the confirmed-stop path, releases the lease only
after stop confirmation, marks the conversation/turn `blocked` with the named
limit, and retains any dispatched usage reservation/hold for reconciliation.

## Admission and refusal contract

Admission checks, in order: request rate limit, agent/tenant/account container
availability, daily container minutes, tenant storage headroom, tenant USD
ceiling, then the existing per-agent budget hold. A refusal returns `429`:

```json
{
  "ok": false,
  "error": "quota exceeded: containers",
  "code": "quota_exceeded",
  "quota": {
    "limit": "containers",
    "scope": "agent",
    "used": 1,
    "max": 1,
    "retryAt": "2026-12-15T00:10:00.000Z"
  }
}
```

`quota.limit` is one of `containers`, `container_minutes`, `storage`,
`usage_usd`; `quota.scope` is `agent`, `tenant`, or `account`. Existing
budget refusal fields (`spentUSD`, `reservedUSD`, `budgetUSD`) are retained
alongside the typed refusal and `Retry-After` when known. Unknown usage emits
`quota.unknown: true` with the known subtotal and blocker source IDs.

Queued work carries no hold. Dequeue re-runs the same admission gate; a refusal
keeps the queue entry and turn persisted with a visible `blocked` state and a
retry at the named reset/expiry rather than dropping it. Immediate admission
refuses before creating a turn or hold.

Storage writes (checkpoints, source checkpoints, and tenant seed snapshots)
reserve projected bytes/objects atomically before the R2 put and revert the
reservation on failure, leaving the previous durable archive and state intact.
Existing R2 objects are not retroactively attributed by migration 0006; only
objects recorded in `quota_storage_objects` count toward the tenant ceiling
until the R1-8c inventory/backfill below is run.

## Storage ownership inventory and backfill (R1-8c)

The tool is `scripts/storage-inventory.ts` with the reusable core in
`src/storage-inventory.ts` (tested in `tests/storage-inventory.test.ts`). It
scans R2 checkpoint/source-checkpoint/tenant-seed keys, resolves the owning
tenant/agent/conversation, and plans or applies `quota_storage_objects` rows.
It only lists R2; it has no R2 put/delete surface, never deletes D1 rows, and
never overwrites an existing row owned by a different tenant/agent.

### Ownership evidence and exclusion categories

Ownership comes only from validated evidence, cross-checked against the D1
`agents` registry:

- **Key prefix:** `tenants/<tenant>/agents/<agent>/account/state.tar.gz` claims
  that tenant/agent; a namespaced conversation id
  (`tenant:<tenant>:agent:<agent>:...`) claims its agent for
  `workspaces/<conversation>/...` keys.
- **Registry:** `conversationOwners[conversationID] = { tenantID, agentID }`
  from an exported conversation registry (needed for DO-id conversation
  directories that carry no tenant prefix).
- **Manifest:** `manifests[objectKey] = { tenantID, agentID }` from checkpoint
  or seed manifests (also the only way to attribute a legacy
  `account/state.tar.gz` seed explicitly). A hint value may be an array to
  represent conflicting claims.

Any object not attributed by one registered owner is reported and skipped:

| Category | Meaning |
|---|---|
| `unowned` | Recognised checkpoint/source/seed key with no key, registry or manifest owner. Includes unnamespaced conversation directories and the legacy `account/state.tar.gz` seed with no manifest. |
| `ambiguous` | Evidence names two or more different tenant/agent pairs (for example key prefix and registry disagree). Candidates and evidence sources are reported. |
| `foreign` | Out-of-scope key layout (for example `workspaces/<id>/checks/...`, `provider-repairs`, other prefixes), or a named tenant/agent that is not registered in D1 `agents`. |
| `corrupt` | Malformed object metadata: empty/invalid key, zero-byte or non-safe-integer size, duplicate listing with conflicting sizes, invalid owner id, or an invalid ownership hint. |

Known objects with an existing `quota_storage_objects` row for a different
tenant/agent are reported under `conflicts` and left untouched. Existing D1 rows
whose object key was not listed in R2 are reported under `orphanedRows` and
never deleted. Known owned objects with changed bytes are planned as
`updates`; unchanged rows are no-ops.

### Snapshot and dry-run

Collect a read-only snapshot while writes are paused: all R2 object metadata
(paginate `cf r2 objects list` until `truncated` is false), the D1 agent
registry (`SELECT id, tenant_id AS tenantID FROM agents ORDER BY id`), existing
`quota_storage_objects` rows (camelCase or snake_case columns are accepted),
and optional `conversationOwners` / `manifests` hints. The canonical JSON shape
is:

```json
{
  "schemaVersion": 1,
  "objects": [{ "key": "workspaces/.../workspace-1.tar.gz", "size": 1234 }],
  "agents": [{ "id": "default", "tenantID": "default" }],
  "existingRows": [{ "objectKey": "tenants/default/agents/default/account/state.tar.gz", "tenantID": "default", "agentID": "default", "bytes": 42, "updatedAt": 1 }],
  "hints": {
    "conversationOwners": { "conversation-id": { "tenantID": "default", "agentID": "default" } },
    "manifests": { "account/state.tar.gz": { "tenantID": "default", "agentID": "default" } }
  }
}
```

Dry-run is the default and writes nothing:

```sh
bun scripts/storage-inventory.ts --snapshot /tmp/storage-snapshot.json > /tmp/storage-inventory-dry-run.json
jq '{summary, excluded, conflicts, orphanedRows, planned}' /tmp/storage-inventory-dry-run.json
```

Review every excluded/conflict/orphan entry before applying. Do not treat an
unowned key as default-agent data by guessing: supply a reviewed registry or
manifest hint only when the ownership is actually known.

### Apply, verification and rollback

Apply requires an explicit flag and the target D1 database id. The CLI writes
all planned inserts/updates in one `cf d1 query <id> --batch` transaction; the
SQL upsert is guarded by the existing tenant/agent owner, so a concurrent
change cannot be reassigned. The CLI exit code is non-zero when the batch fails
or verification does not match; a failed batch rolls back and the report keeps
the plan for a safe retry.

```sh
bun scripts/storage-inventory.ts --snapshot /tmp/storage-snapshot.json \
  --apply --database-id <d1-database-id> > /tmp/storage-inventory-apply.json
jq -e '.apply.committed and .apply.verified' /tmp/storage-inventory-apply.json
```

Backup and rollback notes:

1. Take a D1 time-travel bookmark or export before applying, and record the
   snapshot and both reports (`cf d1 time-travel get-bookmark <id>`).
2. The tool only adds/updates its own `quota_storage_objects` rows. If a run
   must be rolled back, delete only the exact `object_key` rows named in that
   run's `planned.inserts` that did not exist in the pre-apply snapshot; never
   bulk-delete R2 objects or rewrite rows that belonged to another owner. Rows
   named in `planned.updates` can be restored to `previous.bytes` from the report.
3. Re-running the same snapshot is idempotent: no inserts/updates are planned,
   no D1 write occurs, and the changed objects move to `unchanged`.
4. If the snapshot or R2 listing is incomplete or a listing cursor does not
   advance, the run fails closed before any write. Re-collect the snapshot and
   run dry-run again rather than applying a partial inventory.

## Inspection, status and alerts

- `GET /api/limits?tenantID=<tenant>&agentID=<agent>`: operator inspection of
  any tenant; tenant keys with `usage:read` inspect their tenant, agent/channel
  keys stay pinned to their agent. Browser sessions stay bound to their agent.
- `GET /api/usage`: existing usage/budget fields plus `limits` (`containers`
  per scope, `container_minutes`, `storage`, `usage_usd`).
- `GET /api/leases`: operator view of active leases across tenants.
- Conversation `/state`, `/turns`, and turn status include
  `blocked: { code, limit, scope, used, max, state, retryAt? }` when queued,
  blocked, or stopped by quota; status attention reports `quota`.
- Counters: `quota.rejected`, `quota.blocked`, `quota.stopped`,
  `quota.storage_rejected`, `quota.unavailable`, plus per-limit suffixes.
  Alert rules escalate quota stops, storage refusals and authority outages.

## Expected tests

`test/tenancy-quota.test.ts` (core atomic authority), `test/quota-integration.test.ts`
(Settings adapter, admission, queue retry, limits/usage routes, storage),
`test/quota-lease-stop.test.ts` (running renewal stop/hold retention),
`test/runtime-lease.test.ts`, `test/settings-admission-limits.test.ts` and
`tests/storage-inventory.test.ts` (R1-8c inventory mapping, exclusions,
pagination, dry-run, idempotency, failure rollback and no destructive action).