-- R1-8 tenancy quota authority: policies, container leases and metering.
--
-- Container lease capacity is enforced by a single conditional statement per
-- acquire or renewal against three scopes:
--   agent   - min(agent policy, tenant policy)
--   tenant  - sum of all unexpired leases in the tenant
--   account - sum of all unexpired leases across every tenant
--
-- quota_leases.metered_until is the boundary up to which container time has
-- already been written to container_minute_intervals. A renewal moves that
-- boundary and the trigger records only [old metered_until,
-- min(now, old expires_at)], bounded by the previous TTL. Replaying the same
-- renewal therefore cannot bill an interval twice, and expiry cleanup only
-- deletes rows whose expires_at <= now, so a still-leased slot is never freed.
--
-- Policy ceilings are nullable: NULL means that dimension is not configured
-- for the tenant (no ceiling). A missing policy row or missing account cap is
-- treated as authority unavailable by src/tenancy-quota.ts and fails closed.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS account_quota_policies (
  id             TEXT PRIMARY KEY NOT NULL CHECK (id = 'account'),
  max_containers INTEGER NOT NULL CHECK (max_containers >= 1),
  updated_at     INTEGER NOT NULL CHECK (updated_at >= 0)
);

CREATE TABLE IF NOT EXISTS tenant_quota_policies (
  tenant_id               TEXT PRIMARY KEY NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  max_containers          INTEGER NOT NULL CHECK (max_containers >= 1),
  container_minutes_daily INTEGER CHECK (container_minutes_daily IS NULL OR container_minutes_daily >= 0),
  storage_bytes           INTEGER CHECK (storage_bytes IS NULL OR storage_bytes >= 0),
  storage_objects         INTEGER CHECK (storage_objects IS NULL OR storage_objects >= 0),
  usage_usd_daily         REAL CHECK (usage_usd_daily IS NULL OR usage_usd_daily >= 0),
  updated_at              INTEGER NOT NULL CHECK (updated_at >= 0)
);

CREATE TABLE IF NOT EXISTS agent_quota_policies (
  agent_id       TEXT PRIMARY KEY NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  tenant_id      TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  max_containers INTEGER NOT NULL CHECK (max_containers >= 1),
  updated_at     INTEGER NOT NULL CHECK (updated_at >= 0)
);

CREATE INDEX IF NOT EXISTS agent_quota_policies_tenant
  ON agent_quota_policies(tenant_id, agent_id);

CREATE TABLE IF NOT EXISTS quota_leases (
  lease_id      TEXT PRIMARY KEY NOT NULL,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id      TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  acquired_at   INTEGER NOT NULL CHECK (acquired_at >= 0),
  renewed_at    INTEGER NOT NULL CHECK (renewed_at >= acquired_at),
  expires_at    INTEGER NOT NULL CHECK (expires_at > renewed_at),
  metered_until INTEGER NOT NULL CHECK (metered_until >= acquired_at AND metered_until <= renewed_at),
  CHECK (length(lease_id) BETWEEN 1 AND 256)
);

CREATE INDEX IF NOT EXISTS quota_leases_agent
  ON quota_leases(tenant_id, agent_id, expires_at);

CREATE INDEX IF NOT EXISTS quota_leases_tenant
  ON quota_leases(tenant_id, expires_at);

CREATE INDEX IF NOT EXISTS quota_leases_expiry
  ON quota_leases(expires_at);

CREATE TABLE IF NOT EXISTS container_minute_intervals (
  interval_id TEXT PRIMARY KEY NOT NULL,
  lease_id    TEXT NOT NULL,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id    TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  started_at  INTEGER NOT NULL CHECK (started_at >= 0),
  ended_at    INTEGER NOT NULL CHECK (ended_at > started_at),
  duration_ms INTEGER NOT NULL CHECK (duration_ms = ended_at - started_at),
  recorded_at INTEGER NOT NULL CHECK (recorded_at >= 0),
  CHECK (length(interval_id) BETWEEN 1 AND 320)
);

CREATE INDEX IF NOT EXISTS container_minute_intervals_tenant_window
  ON container_minute_intervals(tenant_id, started_at, ended_at);

CREATE INDEX IF NOT EXISTS container_minute_intervals_lease
  ON container_minute_intervals(lease_id, started_at);

-- Meter the previous active interval exactly once when a lease row is renewed
-- or refreshed. The interval is bounded by the previous lease expiry, so a late
-- renewal can never bill more than the TTL it held.
CREATE TRIGGER IF NOT EXISTS quota_leases_meter_renewal
AFTER UPDATE OF renewed_at, expires_at, metered_until ON quota_leases
WHEN NEW.metered_until > OLD.metered_until
BEGIN
  INSERT OR IGNORE INTO container_minute_intervals
    (interval_id, lease_id, tenant_id, agent_id, started_at, ended_at, duration_ms, recorded_at)
  SELECT
    OLD.lease_id || ':' || OLD.metered_until || ':' || MIN(NEW.renewed_at, OLD.expires_at),
    OLD.lease_id,
    OLD.tenant_id,
    OLD.agent_id,
    OLD.metered_until,
    MIN(NEW.renewed_at, OLD.expires_at),
    MIN(NEW.renewed_at, OLD.expires_at) - OLD.metered_until,
    NEW.renewed_at
  WHERE MIN(NEW.renewed_at, OLD.expires_at) > OLD.metered_until;
END;
