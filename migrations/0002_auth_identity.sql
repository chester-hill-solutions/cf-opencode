-- AUTH-1: Better Auth identity tables and tenant ownership.
--
-- Additive by construction: the auth tables use IF NOT EXISTS, so the auth
-- half is a no-op when it has already run. The tenancy rebuild is the one
-- structural statement SQLite cannot express conditionally (it cannot drop a
-- NOT NULL constraint in place); it preserves every row and recreates every
-- index, and D1's migration ledger keeps it once-only.
--
-- D1 always enforces foreign keys and PRAGMA foreign_keys = OFF is a no-op, so
-- a plain DROP TABLE tenants would cascade-delete agents (defer_foreign_keys
-- defers checks, not foreign key actions). The rebuild therefore saves the
-- child rows into unconstrained copies, drops children before the parent, and
-- restores them afterwards.
--
-- D1 applies each migration file atomically: a mid-file failure rolls every
-- statement back and leaves the previous migration applied (docs, and probed
-- under miniflare on 2026-12-09: a forced failure after the child drops restored
-- all rows and left no ledger entry). No partial-recovery procedure is needed.
--
-- Apply through the deployment's D1 migration step.

-- Better Auth's four tables, copied from @chester-hill-solutions/auth-d1's
-- AUTH_DDL so the deployed schema and the adapter's Drizzle schema agree.
CREATE TABLE IF NOT EXISTS "user" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "email" text NOT NULL UNIQUE,
  "email_verified" integer NOT NULL DEFAULT 0,
  "image" text,
  "created_at" integer NOT NULL DEFAULT (unixepoch() * 1000),
  "updated_at" integer NOT NULL DEFAULT (unixepoch() * 1000)
);

CREATE TABLE IF NOT EXISTS "session" (
  "id" text PRIMARY KEY NOT NULL,
  "expires_at" integer NOT NULL,
  "token" text NOT NULL UNIQUE,
  "created_at" integer NOT NULL DEFAULT (unixepoch() * 1000),
  "updated_at" integer NOT NULL DEFAULT (unixepoch() * 1000),
  "ip_address" text,
  "user_agent" text,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "session_userId_idx" ON "session" ("user_id");

CREATE TABLE IF NOT EXISTS "account" (
  "id" text PRIMARY KEY NOT NULL,
  "account_id" text NOT NULL,
  "provider_id" text NOT NULL,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "access_token" text,
  "refresh_token" text,
  "id_token" text,
  "access_token_expires_at" integer,
  "refresh_token_expires_at" integer,
  "scope" text,
  "password" text,
  "created_at" integer NOT NULL DEFAULT (unixepoch() * 1000),
  "updated_at" integer NOT NULL DEFAULT (unixepoch() * 1000)
);

CREATE INDEX IF NOT EXISTS "account_userId_idx" ON "account" ("user_id");

CREATE TABLE IF NOT EXISTS "verification" (
  "id" text PRIMARY KEY NOT NULL,
  "identifier" text NOT NULL,
  "value" text NOT NULL,
  "expires_at" integer NOT NULL,
  "created_at" integer NOT NULL DEFAULT (unixepoch() * 1000),
  "updated_at" integer NOT NULL DEFAULT (unixepoch() * 1000)
);

CREATE INDEX IF NOT EXISTS "verification_identifier_idx" ON "verification" ("identifier");

-- tenants: slack_team_id becomes nullable (a tenant may be email-only) and
-- owner_user_id records the CHS user a browser session binds to. Save the
-- children, rebuild the parent, then restore children in dependency order.
CREATE TABLE agents_auth_saved AS SELECT * FROM agents;
CREATE TABLE channel_bindings_auth_saved AS SELECT * FROM channel_bindings;

DROP TABLE channel_bindings;
DROP TABLE agents;

CREATE TABLE tenants_auth_rebuild (
  id            TEXT PRIMARY KEY,
  slack_team_id TEXT,
  name          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  owner_user_id TEXT REFERENCES "user"("id") ON DELETE SET NULL
);

INSERT INTO tenants_auth_rebuild (id, slack_team_id, name, created_at)
  SELECT id, slack_team_id, name, created_at FROM tenants;

DROP TABLE tenants;

ALTER TABLE tenants_auth_rebuild RENAME TO tenants;

CREATE UNIQUE INDEX IF NOT EXISTS tenants_slack_team_id ON tenants(slack_team_id);

CREATE INDEX IF NOT EXISTS tenants_owner_user_id ON tenants(owner_user_id);

-- Original tenancy DDL from 0001, restored with its rows and indexes.
CREATE TABLE agents (
  id               TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  workspace_repo   TEXT,
  workspace_branch TEXT,
  model            TEXT,
  created_at       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS agents_tenant ON agents(tenant_id);

INSERT INTO agents (id, tenant_id, name, workspace_repo, workspace_branch, model, created_at)
  SELECT id, tenant_id, name, workspace_repo, workspace_branch, model, created_at FROM agents_auth_saved;

CREATE TABLE channel_bindings (
  slack_team_id TEXT NOT NULL,
  channel_id    TEXT NOT NULL,
  agent_id      TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (slack_team_id, channel_id)
);

CREATE INDEX IF NOT EXISTS channel_bindings_agent ON channel_bindings(agent_id);

INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at)
  SELECT slack_team_id, channel_id, agent_id, created_at FROM channel_bindings_auth_saved;

DROP TABLE agents_auth_saved;
DROP TABLE channel_bindings_auth_saved;
