-- workspace_repo, workspace_branch, and model are legacy columns;
-- configuration now lives in each agent's Settings DO.
-- `local:<tenant>` is a bootstrap Slack-team sentinel, promoted on Slack install.
ALTER TABLE agents ADD COLUMN description TEXT;
ALTER TABLE agents ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE agents ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agents ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS agents_one_default_per_tenant ON agents(tenant_id) WHERE is_default = 1;
CREATE INDEX IF NOT EXISTS agents_tenant_name ON agents(tenant_id, name);
