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
Existing R2 objects are not retroactively attributed by this migration; only
objects recorded in `quota_storage_objects` count toward the tenant ceiling
until an inventory/backfill is run.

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
`test/runtime-lease.test.ts` and `test/settings-admission-limits.test.ts`.