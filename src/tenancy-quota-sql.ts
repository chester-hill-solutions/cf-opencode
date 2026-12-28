/** SQL statements and row shapes for the tenancy quota authority. */

const LEASE_CAPACITY_CONDITIONS_SQL = `
   AND (
     SELECT COUNT(*) FROM quota_leases l
      WHERE l.expires_at > ?4
        AND NOT (l.lease_id = ?1 AND l.tenant_id = ?2 AND l.agent_id = ?3)
        AND l.tenant_id = a.tenant_id AND l.agent_id = a.id
   ) < MIN(tp.max_containers, COALESCE(ap.max_containers, tp.max_containers))
   AND (
     SELECT COUNT(*) FROM quota_leases l
      WHERE l.expires_at > ?4
        AND NOT (l.lease_id = ?1 AND l.tenant_id = ?2 AND l.agent_id = ?3)
        AND l.tenant_id = a.tenant_id
   ) < tp.max_containers
   AND (
     SELECT COUNT(*) FROM quota_leases l
      WHERE l.expires_at > ?4
        AND NOT (l.lease_id = ?1 AND l.tenant_id = ?2 AND l.agent_id = ?3)
   ) < ac.max_containers
   AND (
     tp.container_minutes_daily IS NULL
     OR COALESCE((
       SELECT SUM(MIN(i.ended_at, ?7) - MAX(i.started_at, ?6))
         FROM container_minute_intervals i
        WHERE i.tenant_id = a.tenant_id AND i.started_at < ?7 AND i.ended_at > ?6
     ), 0) + COALESCE((
       SELECT MAX(0, MIN(?4, q.expires_at) - q.metered_until)
         FROM quota_leases q
        WHERE q.lease_id = ?1 AND q.tenant_id = ?2 AND q.agent_id = ?3
     ), 0) < tp.container_minutes_daily * 60000
   )`

export const ACQUIRE_LEASE_SQL = `
INSERT INTO quota_leases (lease_id, tenant_id, agent_id, acquired_at, renewed_at, expires_at, metered_until)
SELECT ?1, a.tenant_id, a.id, ?4, ?4, ?5, ?4
  FROM agents a
  JOIN tenant_quota_policies tp ON tp.tenant_id = a.tenant_id
  JOIN account_quota_policies ac ON ac.id = 'account'
  LEFT JOIN agent_quota_policies ap ON ap.agent_id = a.id AND ap.tenant_id = a.tenant_id
 WHERE a.id = ?3 AND a.tenant_id = ?2
${LEASE_CAPACITY_CONDITIONS_SQL}
ON CONFLICT(lease_id) DO UPDATE SET
  acquired_at = CASE WHEN quota_leases.expires_at <= ?4 THEN ?4 ELSE quota_leases.acquired_at END,
  renewed_at = ?4,
  expires_at = ?5,
  metered_until = ?4
WHERE quota_leases.tenant_id = excluded.tenant_id
  AND quota_leases.agent_id = excluded.agent_id`

export const RENEW_LEASE_SQL = `
UPDATE quota_leases
   SET renewed_at = ?4,
       expires_at = ?5,
       metered_until = ?4
 WHERE lease_id = ?1 AND tenant_id = ?2 AND agent_id = ?3
   AND expires_at > ?4
   AND EXISTS (
     SELECT 1
       FROM agents a
       JOIN tenant_quota_policies tp ON tp.tenant_id = a.tenant_id
       JOIN account_quota_policies ac ON ac.id = 'account'
       LEFT JOIN agent_quota_policies ap ON ap.agent_id = a.id AND ap.tenant_id = a.tenant_id
      WHERE a.id = ?3 AND a.tenant_id = ?2
${LEASE_CAPACITY_CONDITIONS_SQL}
   )`

export const RELEASE_METER_SQL = `
INSERT OR IGNORE INTO container_minute_intervals
  (interval_id, lease_id, tenant_id, agent_id, started_at, ended_at, duration_ms, recorded_at)
SELECT l.lease_id || ':' || l.metered_until || ':' || MIN(?4, l.expires_at),
       l.lease_id, l.tenant_id, l.agent_id, l.metered_until,
       MIN(?4, l.expires_at), MIN(?4, l.expires_at) - l.metered_until, ?4
  FROM quota_leases l
 WHERE l.lease_id = ?1 AND l.tenant_id = ?2 AND l.agent_id = ?3
   AND MIN(?4, l.expires_at) > l.metered_until`

export const RELEASE_DELETE_SQL =
  "DELETE FROM quota_leases WHERE lease_id = ?1 AND tenant_id = ?2 AND agent_id = ?3"

export const SWEEP_METER_SQL = `
INSERT OR IGNORE INTO container_minute_intervals
  (interval_id, lease_id, tenant_id, agent_id, started_at, ended_at, duration_ms, recorded_at)
SELECT lease_id || ':' || metered_until || ':' || expires_at,
       lease_id, tenant_id, agent_id, metered_until, expires_at,
       expires_at - metered_until, ?1
  FROM quota_leases
 WHERE expires_at <= ?1 AND expires_at > metered_until`

export const SWEEP_DELETE_SQL = "DELETE FROM quota_leases WHERE expires_at <= ?1"

export const RECORD_INTERVAL_SQL = `
INSERT OR IGNORE INTO container_minute_intervals
  (interval_id, lease_id, tenant_id, agent_id, started_at, ended_at, duration_ms, recorded_at)
SELECT ?1, ?2, a.tenant_id, a.id, ?4, ?5, ?6, ?7
  FROM agents a
 WHERE a.id = ?3 AND a.tenant_id = ?8`

export const POLICY_CONTEXT_SQL = `
SELECT tp.max_containers AS tenant_cap,
       tp.container_minutes_daily AS container_minutes_daily,
       ap.max_containers AS agent_cap,
       ac.max_containers AS account_cap
  FROM tenants t
  JOIN agents a ON a.id = ?2 AND a.tenant_id = t.id
  LEFT JOIN tenant_quota_policies tp ON tp.tenant_id = t.id
  LEFT JOIN agent_quota_policies ap ON ap.agent_id = a.id AND ap.tenant_id = t.id
  LEFT JOIN account_quota_policies ac ON ac.id = 'account'
 WHERE t.id = ?1`

export const SCOPE_COUNTS_SQL = `
SELECT
  (SELECT COUNT(*) FROM quota_leases WHERE tenant_id = ?1 AND agent_id = ?2 AND expires_at > ?3) AS agent_used,
  (SELECT MIN(expires_at) FROM quota_leases WHERE tenant_id = ?1 AND agent_id = ?2 AND expires_at > ?3) AS agent_retry,
  (SELECT COUNT(*) FROM quota_leases WHERE tenant_id = ?1 AND expires_at > ?3) AS tenant_used,
  (SELECT MIN(expires_at) FROM quota_leases WHERE tenant_id = ?1 AND expires_at > ?3) AS tenant_retry,
  (SELECT COUNT(*) FROM quota_leases WHERE expires_at > ?3) AS account_used,
  (SELECT MIN(expires_at) FROM quota_leases WHERE expires_at > ?3) AS account_retry`

// Both projections bind tenant, agent and the same expiry boundary.
export const POLICY_COUNTS_SQL = `
SELECT * FROM (${POLICY_CONTEXT_SQL}) CROSS JOIN (${SCOPE_COUNTS_SQL})`

export const LEASE_COUNTS_SQL = `
SELECT l.*, counts.* FROM quota_leases l CROSS JOIN (${SCOPE_COUNTS_SQL}) counts
 WHERE l.tenant_id = ?1 AND l.agent_id = ?2 AND l.lease_id = ?4`

export const MINUTE_USAGE_SQL = `
SELECT COALESCE(SUM(MIN(ended_at, ?3) - MAX(started_at, ?2)), 0) AS used_ms
  FROM container_minute_intervals
 WHERE tenant_id = ?1 AND started_at < ?3 AND ended_at > ?2`

export interface QuotaAccountPolicyRow {
  max_containers: number
  updated_at: number
}

export interface QuotaTenantPolicyRow {
  tenant_id: string
  max_containers: number
  container_minutes_daily: number | null
  storage_bytes: number | null
  storage_objects: number | null
  usage_usd_daily: number | null
  updated_at: number
}

export interface QuotaAgentPolicyRow {
  tenant_id: string
  agent_id: string
  max_containers: number
  updated_at: number
}

export interface QuotaLeaseRow {
  lease_id: string
  tenant_id: string
  agent_id: string
  acquired_at: number
  renewed_at: number
  expires_at: number
  metered_until: number
}

export interface QuotaPolicyContextRow {
  tenant_cap: number | null
  container_minutes_daily: number | null
  agent_cap: number | null
  account_cap: number | null
}

export interface QuotaScopeCountsRow {
  agent_used: number
  agent_retry: number | null
  tenant_used: number
  tenant_retry: number | null
  account_used: number
  account_retry: number | null
}

export interface QuotaMinuteUsageRow {
  used_ms: number
}
