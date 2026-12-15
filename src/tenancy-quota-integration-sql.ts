/** SQL statements owned by the R1-8b quota integration layer. */

export const PROJECTED_MINUTE_USAGE_SQL = `
SELECT
  COALESCE((
    SELECT SUM(MIN(ended_at, ?3) - MAX(started_at, ?2))
      FROM container_minute_intervals
     WHERE tenant_id = ?1 AND started_at < ?3 AND ended_at > ?2
  ), 0) + COALESCE((
    SELECT SUM(MAX(0, MIN(?4, expires_at) - metered_until))
      FROM quota_leases
     WHERE tenant_id = ?1 AND expires_at > ?4
  ), 0) AS used_ms`

export const USAGE_DAY_SQL = `
SELECT COALESCE(SUM(actual_usd), 0) AS actual_usd,
       MAX(unknown) AS unknown,
       unknown_sources
  FROM quota_usage_daily
 WHERE tenant_id = ?1 AND day = ?2`

export const UNKNOWN_USAGE_SOURCES_SQL = `
SELECT agent_id, unknown_sources
  FROM quota_usage_daily
 WHERE tenant_id = ?1 AND day = ?2 AND unknown = 1
 ORDER BY agent_id`

export const USAGE_HOLDS_SQL = `
SELECT COALESCE(SUM(amount_usd), 0) AS reserved_usd
  FROM quota_usage_holds
 WHERE tenant_id = ?1 AND day = ?2 AND expires_at > ?3`

export const STORAGE_USAGE_SQL = `
SELECT COALESCE(SUM(bytes), 0) AS used_bytes,
       COUNT(*) AS used_objects
  FROM quota_storage_objects
 WHERE tenant_id = ?1`

export const RESERVE_USAGE_HOLD_SQL = `
INSERT INTO quota_usage_holds (hold_id, tenant_id, agent_id, day, amount_usd, created_at, expires_at)
SELECT ?1, a.tenant_id, a.id, ?2, ?3, ?4, ?5
  FROM agents a
  JOIN tenant_quota_policies tp ON tp.tenant_id = a.tenant_id
 WHERE a.id = ?6 AND a.tenant_id = ?7
   AND tp.usage_usd_daily IS NOT NULL
   AND (
     COALESCE((
       SELECT SUM(actual_usd) FROM quota_usage_daily d
        WHERE d.tenant_id = a.tenant_id AND d.day = ?2
     ), 0) + COALESCE((
       SELECT SUM(amount_usd) FROM quota_usage_holds h
        WHERE h.tenant_id = a.tenant_id AND h.day = ?2
          AND h.expires_at > ?4 AND h.hold_id <> ?1
     ), 0) + ?3
   ) <= tp.usage_usd_daily`

export const RESERVE_STORAGE_OBJECT_SQL = `
INSERT INTO quota_storage_objects (object_key, tenant_id, agent_id, bytes, updated_at)
SELECT ?1, a.tenant_id, a.id, ?2, ?3
  FROM agents a
  JOIN tenant_quota_policies tp ON tp.tenant_id = a.tenant_id
 WHERE a.id = ?4 AND a.tenant_id = ?5
   AND (
     tp.storage_bytes IS NULL OR
     COALESCE((
       SELECT SUM(bytes) FROM quota_storage_objects s
        WHERE s.tenant_id = a.tenant_id AND s.object_key <> ?1
     ), 0) + ?2 <= tp.storage_bytes
   )
   AND (
     tp.storage_objects IS NULL OR
     (SELECT COUNT(*) FROM quota_storage_objects s
       WHERE s.tenant_id = a.tenant_id AND s.object_key <> ?1) + 1 <= tp.storage_objects
   )
ON CONFLICT(object_key) DO UPDATE SET
  tenant_id = excluded.tenant_id,
  agent_id = excluded.agent_id,
  bytes = excluded.bytes,
  updated_at = excluded.updated_at
WHERE quota_storage_objects.tenant_id = excluded.tenant_id`

export const SYNC_USAGE_DAILY_SQL = `
INSERT INTO quota_usage_daily (tenant_id, agent_id, day, actual_usd, unknown, unknown_sources, updated_at)
SELECT a.tenant_id, a.id, ?3, ?4, ?5, ?6, ?7
  FROM agents a
 WHERE a.id = ?1 AND a.tenant_id = ?2
ON CONFLICT(tenant_id, agent_id, day) DO UPDATE SET
  actual_usd = excluded.actual_usd,
  unknown = excluded.unknown,
  unknown_sources = excluded.unknown_sources,
  updated_at = excluded.updated_at`

