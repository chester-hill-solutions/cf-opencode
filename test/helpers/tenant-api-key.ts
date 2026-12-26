/**
 * Test-only helper: issue a hashed tenant API key for existing Worker tests
 * that exercise routes behind tenant authentication. Never used by production.
 */

// @ts-expect-error SQL text asset applied by the test harness
import apiKeysMigration from "../../migrations/0004_api_keys.sql?raw"
import {
  API_KEY_CAPABILITIES,
  createApiKey,
  type ApiKeyCapability,
  type ApiKeyScope,
  type ApiKeysDatabase,
} from "../../src/api-keys"
import { sha256Hex } from "../../src/control-auth"
import type { Env } from "../../src/env"
import { conversationKey } from "../../src/tenancy"
import { DEFAULT_AGENT } from "../../src/vault"
import { applyMigration } from "./tenancy-schema"

const applied = new WeakSet<object>()

async function ensureSchema(db: ApiKeysDatabase): Promise<void> {
  if (applied.has(db as unknown as object)) return
  await applyMigration(db as unknown as Parameters<typeof applyMigration>[0], apiKeysMigration)
  applied.add(db as unknown as object)
}

async function ensureTenantAndAgent(
  db: ApiKeysDatabase,
  scope: ApiKeyScope,
): Promise<void> {
  const within = (value: string) => value.slice(0, 56)
  const team = "TAPI" + (await sha256Hex(scope.tenantID)).slice(0, 16)
  const now = Date.now()
  await db.prepare(
    "INSERT OR IGNORE INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4)",
  ).bind(within(scope.tenantID), team, "API key fixture", now).run()
  if (scope.agentID) {
    await db.prepare(
      "INSERT OR IGNORE INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)",
    ).bind(within(scope.agentID), scope.tenantID, scope.agentID, now).run()
  }
  const raw = db as unknown as D1Database
  await raw.prepare("INSERT OR IGNORE INTO account_quota_policies (id, max_containers, updated_at) SELECT 'account', 1000, ?1 WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'account_quota_policies')")
    .bind(now).run().catch(() => undefined)
  await raw.prepare("INSERT OR IGNORE INTO tenant_quota_policies (tenant_id, max_containers, updated_at) SELECT ?1, 100, ?2 WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tenant_quota_policies')")
    .bind(within(scope.tenantID), now).run().catch(() => undefined)
}

export async function issueTestTenantKey(
  env: Pick<Env, "TENANCY">,
  scope: ApiKeyScope,
  capabilities: readonly ApiKeyCapability[] = API_KEY_CAPABILITIES,
  name = "test tenant key",
): Promise<string> {
  if (!env.TENANCY) throw new Error("TENANCY binding is required for a tenant API key fixture")
  const db = env.TENANCY as unknown as ApiKeysDatabase
  await ensureSchema(db)
  await ensureTenantAndAgent(db, scope)
  const creatorScope: ApiKeyScope = {
    kind: "tenant", tenantID: scope.tenantID, agentID: null, slackTeamID: null, channelID: null,
  }
  const created = await createApiKey(db, {
    actorID: "operator:test",
    scope: creatorScope,
    capabilities: API_KEY_CAPABILITIES,
  }, { name, scope, capabilities })
  return created.token
}

export function tenantKeyScope(tenantID: string, agentID: string | null = null): ApiKeyScope {
  return agentID
    ? { kind: "agent", tenantID, agentID, slackTeamID: null, channelID: null }
    : { kind: "tenant", tenantID, agentID: null, slackTeamID: null, channelID: null }
}

/** Issue a key for the seeded default tenant/agent used by legacy Worker fixtures. */
export async function defaultTenantKey(
  env: Pick<Env, "TENANCY">,
  capabilities: readonly ApiKeyCapability[] = API_KEY_CAPABILITIES,
  name = "default tenant fixture key",
): Promise<string> {
  return issueTestTenantKey(env, tenantKeyScope(DEFAULT_AGENT.tenantID, DEFAULT_AGENT.agentID), capabilities, name)
}

/** Ready-to-spread bearer header for the seeded default tenant/agent. */
export async function defaultTenantAuth(
  env: Pick<Env, "TENANCY">,
  capabilities: readonly ApiKeyCapability[] = API_KEY_CAPABILITIES,
  name = "default tenant fixture key",
): Promise<{ authorization: string }> {
  return { authorization: "Bearer " + await defaultTenantKey(env, capabilities, name) }
}

/** Tenant-namespaced conversation key for the seeded default tenant/agent. */
export function defaultConversationKey(suffix: string): string {
  return conversationKey(DEFAULT_AGENT, suffix)
}
