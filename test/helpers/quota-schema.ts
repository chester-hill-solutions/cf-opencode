import { applyMigration } from "./tenancy-schema"
// @ts-expect-error SQL text asset applied by the test harness
import quotaMigration from "../../migrations/0005_tenancy_quota.sql?raw"
// @ts-expect-error SQL text asset applied by the test harness
import quotaIntegrationMigration from "../../migrations/0006_quota_integration.sql?raw"

export async function applyQuotaMigrations(database: unknown): Promise<void> {
  const db = database as Parameters<typeof applyMigration>[0]
  await applyMigration(db, quotaMigration)
  await applyMigration(db, quotaIntegrationMigration)
}

export async function seedTestTenantQuota(database: unknown, tenantID: string, now = Date.now(), maxContainers = 10): Promise<void> {
  const db = database as D1Database
  await db.prepare("INSERT OR IGNORE INTO account_quota_policies (id, max_containers, updated_at) VALUES ('account', 1000, ?1)")
    .bind(now).run()
  await db.prepare("INSERT OR REPLACE INTO tenant_quota_policies (tenant_id, max_containers, updated_at) VALUES (?1, ?2, ?3)")
    .bind(tenantID, maxContainers, now).run()
}