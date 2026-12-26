import { beforeEach } from "vitest"
import { env } from "cloudflare:test"
import { applyMigration, applyTenancySchema } from "./tenancy-schema"
// @ts-expect-error SQL text asset applied by the test harness
import quotaMigration from "../../migrations/0005_tenancy_quota.sql?raw"
// @ts-expect-error SQL text asset applied by the test harness
import quotaIntegrationMigration from "../../migrations/0006_quota_integration.sql?raw"

// Every worker test env carries the TENANCY D1 binding (wrangler.test.jsonc);
// with the schema applied and no binding rows, resolution stays legacy
// (undefined) exactly as before the binding existed.
await applyTenancySchema(env.TENANCY)

// beforeEach hooks run after every test file's beforeAll, so 0002 rebuilds are
// complete before the quota tables (with their tenant/agent FKs) are created.
// Generic test rows get generous default ceilings; tests that exercise quotas
// cleanup/replace them in their own hooks.
beforeEach(async () => {
  if (!env.TENANCY) return
  const db = env.TENANCY as unknown as Parameters<typeof applyMigration>[0]
  const raw = env.TENANCY as unknown as D1Database
  const present = await raw.prepare(
    "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('quota_leases', 'quota_usage_daily')",
  ).bind().first<{ count: number }>()
  if (Number(present?.count ?? 0) < 2) {
    await applyMigration(db, quotaMigration)
    await applyMigration(db, quotaIntegrationMigration)
  }
  const now = Date.now()
  const agentCount = await raw.prepare("SELECT COUNT(*) AS count FROM agents").bind().first<{ count: number }>()
  if (Number(agentCount?.count ?? 0) === 0) {
    await raw.prepare("INSERT OR IGNORE INTO tenants (id, slack_team_id, name, created_at) VALUES ('default', 'TDEFAULT', 'Default', ?1)")
      .bind(now).run()
    await raw.prepare("INSERT OR IGNORE INTO agents (id, tenant_id, name, created_at) VALUES ('default', 'default', 'Default', ?1)")
      .bind(now).run()
  }
  await raw.prepare("INSERT OR IGNORE INTO account_quota_policies (id, max_containers, updated_at) VALUES ('account', 1000, ?1)")
    .bind(now).run()
  const tenants = await raw.prepare("SELECT id FROM tenants").bind().all<{ id: string }>()
  for (const tenant of tenants.results) {
    await raw.prepare("INSERT OR IGNORE INTO tenant_quota_policies (tenant_id, max_containers, updated_at) VALUES (?1, 100, ?2)")
      .bind(tenant.id, now).run()
  }
})