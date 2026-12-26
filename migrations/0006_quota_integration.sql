-- R1-8b quota integration: usage ledger, usage holds and storage attribution.
--
-- The lease authority in 0005 remains the only container-concurrency source.
-- These tables add the remaining tenant quota dimensions as atomic D1 gates:
--   quota_usage_daily   - per-agent settled spend mirrored from Settings usage.
--   quota_usage_holds   - admission holds keyed by budget reservation ID.
--   quota_storage_objects - owned R2 object bytes/object count for checkpoints/seeds.
--
-- Missing tenant/account policy rows still fail closed in the authority; these
-- tables only hold metering facts, never fallback allowances.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS quota_usage_daily (
  tenant_id        TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id         TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  day              TEXT NOT NULL CHECK (length(day) = 10 AND day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  actual_usd       REAL NOT NULL CHECK (actual_usd >= 0),
  unknown          INTEGER NOT NULL DEFAULT 0 CHECK (unknown IN (0, 1)),
  unknown_sources  TEXT,
  updated_at       INTEGER NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (tenant_id, agent_id, day)
);

CREATE INDEX IF NOT EXISTS quota_usage_daily_tenant_day
  ON quota_usage_daily(tenant_id, day);

CREATE TABLE IF NOT EXISTS quota_usage_holds (
  hold_id      TEXT PRIMARY KEY NOT NULL,
  tenant_id    TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id     TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  day          TEXT NOT NULL CHECK (length(day) = 10 AND day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  amount_usd   REAL NOT NULL CHECK (amount_usd >= 0),
  created_at   INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at   INTEGER NOT NULL CHECK (expires_at > created_at),
  CHECK (length(hold_id) BETWEEN 1 AND 256)
);

CREATE INDEX IF NOT EXISTS quota_usage_holds_tenant_day
  ON quota_usage_holds(tenant_id, day, expires_at);

CREATE TABLE IF NOT EXISTS quota_storage_objects (
  object_key  TEXT PRIMARY KEY NOT NULL,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id    TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  bytes       INTEGER NOT NULL CHECK (bytes >= 0),
  updated_at  INTEGER NOT NULL CHECK (updated_at >= 0),
  CHECK (length(object_key) BETWEEN 1 AND 512)
);

CREATE INDEX IF NOT EXISTS quota_storage_objects_tenant
  ON quota_storage_objects(tenant_id, object_key);
