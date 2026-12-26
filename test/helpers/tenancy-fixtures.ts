import { runInDurableObject } from "cloudflare:test"
import type { Env } from "../../src/env"
import { DEFAULT_AGENT, agentSettingsName } from "../../src/vault"
import type { AgentRef } from "../../src/tenancy"

/** The Settings DO every un-namespaced conversation resolves to. */
export function defaultAgentSettings(env: Pick<Env, "SETTINGS">) {
  return env.SETTINGS.getByName(agentSettingsName(DEFAULT_AGENT))
}

/** Seed raw settings fields on the default agent DO (test fixture only). */
export async function seedDefaultAgentSettings(env: Pick<Env, "SETTINGS">, patch: Record<string, unknown> = {}) {
  await runInDurableObject(defaultAgentSettings(env), async (_instance, state) => {
    const current = await state.storage.get<Record<string, unknown>>("settings") ?? {}
    await state.storage.put("settings", { ...current, ...patch })
  })
}

/** Insert a tenant, agent and channel binding; idempotent per binding. */
export async function seedTenantBinding(
  env: Pick<Env, "TENANCY">,
  options: { teamID?: string; channelID?: string; agent?: AgentRef; tenantName?: string } = {},
): Promise<AgentRef> {
  const { teamID = "T1", channelID = "C1", agent = DEFAULT_AGENT, tenantName = "Fixture" } = options
  const db = env.TENANCY
  if (!db) throw new Error("TENANCY binding is required for a tenant fixture")
  const at = Date.now()
  await db.prepare("INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET slack_team_id = excluded.slack_team_id")
    .bind(agent.tenantID, teamID, tenantName, at).run()
  await db.prepare("INSERT OR IGNORE INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(agent.agentID, agent.tenantID, agent.agentID, at).run()
  await db.prepare("INSERT OR REPLACE INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(teamID, channelID, agent.agentID, at).run()
  await db.prepare("INSERT OR IGNORE INTO account_quota_policies (id, max_containers, updated_at) SELECT 'account', 1000, ?1 WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'account_quota_policies')")
    .bind(at).run().catch(() => undefined)
  await db.prepare("INSERT OR IGNORE INTO tenant_quota_policies (tenant_id, max_containers, updated_at) SELECT ?1, 100, ?2 WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tenant_quota_policies')")
    .bind(agent.tenantID, at).run().catch(() => undefined)
  return agent
}

/** Fake TENANCY for tests that build a plain object env instead of D1. */
export function fakeTenancy(binding: { tenant_id: string; agent_id: string } | null) {
  return { prepare: () => ({ bind: () => ({ first: async () => binding }) }) }
}
