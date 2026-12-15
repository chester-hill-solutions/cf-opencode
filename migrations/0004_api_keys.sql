-- R1-6 API keys: hashed, scoped, revocable credentials.
--
-- Only the SHA-256 digest of the full token is stored. The public key id (kid)
-- is the row primary key and also embedded in the token for indexed lookup;
-- token_prefix is a short display fingerprint and never contains the secret.
--
-- Scope is a closed hierarchy inside one tenant:
--   tenant  - tenant_id only
--   agent   - tenant_id + agent_id
--   channel - tenant_id + agent_id + slack_team_id + channel_id
-- The live tenant/agent/channel-binding ownership is re-checked on every use,
-- so either side of a binding can be revoked while the key row stays for audit.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS api_keys (
  id            TEXT PRIMARY KEY NOT NULL,
  token_sha256  TEXT NOT NULL,
  token_prefix  TEXT NOT NULL,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id      TEXT REFERENCES agents(id) ON DELETE CASCADE,
  scope_kind    TEXT NOT NULL,
  slack_team_id TEXT,
  channel_id    TEXT,
  capabilities  TEXT NOT NULL,
  name          TEXT NOT NULL,
  created_by    TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER,
  revoked_at    INTEGER,
  revoked_by    TEXT,
  rotated_from  TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
  last_used_at  INTEGER,
  CHECK (length(id) = 24 AND id NOT GLOB '*[^0-9a-f]*'),
  CHECK (length(token_sha256) = 64 AND token_sha256 NOT GLOB '*[^0-9a-f]*'),
  CHECK (length(token_prefix) BETWEEN 8 AND 32 AND substr(token_prefix, 1, 7) = 'ska_v1_'),
  CHECK (
    length(tenant_id) BETWEEN 1 AND 64 AND substr(tenant_id, 1, 1) GLOB '[A-Za-z0-9]'
    AND tenant_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  CHECK (
    agent_id IS NULL OR (
      length(agent_id) BETWEEN 1 AND 64 AND substr(agent_id, 1, 1) GLOB '[A-Za-z0-9]'
      AND agent_id NOT GLOB '*[^A-Za-z0-9_-]*'
    )
  ),
  CHECK (scope_kind IN ('tenant', 'agent', 'channel')),
  CHECK (
    (scope_kind = 'tenant' AND agent_id IS NULL AND slack_team_id IS NULL AND channel_id IS NULL)
    OR (scope_kind = 'agent' AND agent_id IS NOT NULL AND slack_team_id IS NULL AND channel_id IS NULL)
    OR (scope_kind = 'channel' AND agent_id IS NOT NULL AND slack_team_id IS NOT NULL AND channel_id IS NOT NULL)
  ),
  CHECK (
    slack_team_id IS NULL OR (
      length(slack_team_id) BETWEEN 1 AND 64 AND slack_team_id NOT GLOB '*[^A-Za-z0-9_-]*'
    )
  ),
  CHECK (
    channel_id IS NULL OR (
      length(channel_id) BETWEEN 1 AND 64 AND channel_id NOT GLOB '*[^A-Za-z0-9_-]*'
    )
  ),
  -- Closed vocabulary, canonical order, no duplicates, at least one capability.
  CHECK (capabilities IN (
    '["conversations:read"]',
    '["conversations:submit"]',
    '["conversations:read","conversations:submit"]',
    '["conversations:control"]',
    '["conversations:read","conversations:control"]',
    '["conversations:submit","conversations:control"]',
    '["conversations:read","conversations:submit","conversations:control"]',
    '["settings:write"]',
    '["conversations:read","settings:write"]',
    '["conversations:submit","settings:write"]',
    '["conversations:read","conversations:submit","settings:write"]',
    '["conversations:control","settings:write"]',
    '["conversations:read","conversations:control","settings:write"]',
    '["conversations:submit","conversations:control","settings:write"]',
    '["conversations:read","conversations:submit","conversations:control","settings:write"]',
    '["usage:read"]',
    '["conversations:read","usage:read"]',
    '["conversations:submit","usage:read"]',
    '["conversations:read","conversations:submit","usage:read"]',
    '["conversations:control","usage:read"]',
    '["conversations:read","conversations:control","usage:read"]',
    '["conversations:submit","conversations:control","usage:read"]',
    '["conversations:read","conversations:submit","conversations:control","usage:read"]',
    '["settings:write","usage:read"]',
    '["conversations:read","settings:write","usage:read"]',
    '["conversations:submit","settings:write","usage:read"]',
    '["conversations:read","conversations:submit","settings:write","usage:read"]',
    '["conversations:control","settings:write","usage:read"]',
    '["conversations:read","conversations:control","settings:write","usage:read"]',
    '["conversations:submit","conversations:control","settings:write","usage:read"]',
    '["conversations:read","conversations:submit","conversations:control","settings:write","usage:read"]',
    '["keys:manage"]',
    '["conversations:read","keys:manage"]',
    '["conversations:submit","keys:manage"]',
    '["conversations:read","conversations:submit","keys:manage"]',
    '["conversations:control","keys:manage"]',
    '["conversations:read","conversations:control","keys:manage"]',
    '["conversations:submit","conversations:control","keys:manage"]',
    '["conversations:read","conversations:submit","conversations:control","keys:manage"]',
    '["settings:write","keys:manage"]',
    '["conversations:read","settings:write","keys:manage"]',
    '["conversations:submit","settings:write","keys:manage"]',
    '["conversations:read","conversations:submit","settings:write","keys:manage"]',
    '["conversations:control","settings:write","keys:manage"]',
    '["conversations:read","conversations:control","settings:write","keys:manage"]',
    '["conversations:submit","conversations:control","settings:write","keys:manage"]',
    '["conversations:read","conversations:submit","conversations:control","settings:write","keys:manage"]',
    '["usage:read","keys:manage"]',
    '["conversations:read","usage:read","keys:manage"]',
    '["conversations:submit","usage:read","keys:manage"]',
    '["conversations:read","conversations:submit","usage:read","keys:manage"]',
    '["conversations:control","usage:read","keys:manage"]',
    '["conversations:read","conversations:control","usage:read","keys:manage"]',
    '["conversations:submit","conversations:control","usage:read","keys:manage"]',
    '["conversations:read","conversations:submit","conversations:control","usage:read","keys:manage"]',
    '["settings:write","usage:read","keys:manage"]',
    '["conversations:read","settings:write","usage:read","keys:manage"]',
    '["conversations:submit","settings:write","usage:read","keys:manage"]',
    '["conversations:read","conversations:submit","settings:write","usage:read","keys:manage"]',
    '["conversations:control","settings:write","usage:read","keys:manage"]',
    '["conversations:read","conversations:control","settings:write","usage:read","keys:manage"]',
    '["conversations:submit","conversations:control","settings:write","usage:read","keys:manage"]',
    '["conversations:read","conversations:submit","conversations:control","settings:write","usage:read","keys:manage"]'
  )),
  CHECK (length(name) BETWEEN 1 AND 120 AND trim(name) <> ''),
  CHECK (length(created_by) BETWEEN 1 AND 128),
  CHECK (created_at > 0),
  CHECK (expires_at IS NULL OR expires_at > created_at),
  CHECK (
    (revoked_at IS NULL AND revoked_by IS NULL)
    OR (
      revoked_at IS NOT NULL AND revoked_by IS NOT NULL
      AND length(revoked_by) BETWEEN 1 AND 128 AND revoked_at >= created_at
    )
  ),
  CHECK (rotated_from IS NULL OR (length(rotated_from) = 24 AND rotated_from <> id)),
  CHECK (last_used_at IS NULL OR last_used_at >= created_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS api_keys_token_sha256
  ON api_keys (token_sha256);

CREATE INDEX IF NOT EXISTS api_keys_tenant_listing
  ON api_keys (tenant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS api_keys_tenant_agent_listing
  ON api_keys (tenant_id, agent_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS api_keys_tenant_channel
  ON api_keys (tenant_id, slack_team_id, channel_id)
  WHERE scope_kind = 'channel';

CREATE INDEX IF NOT EXISTS api_keys_rotated_from
  ON api_keys (rotated_from)
  WHERE rotated_from IS NOT NULL;
