import { beforeEach, describe, expect, it } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { collectMetrics, type MetricsRouteEnv } from "../src/metrics-route"
import { enumerateAgents, type AgentRef, type TenancyDatabase } from "../src/tenancy"
import { agentSettingsName, type SettingsHandle } from "../src/vault"

const A: AgentRef = { tenantID: "tenant-a", agentID: "agent-a" }
const B: AgentRef = { tenantID: "tenant-b", agentID: "agent-b" }
const GLOBAL = "global"
const today = () => new Date().toISOString().slice(0, 10)
const settings = (name: string) => env.SETTINGS.getByName(name)

function tenancy(): TenancyDatabase {
  if (!env.TENANCY) throw new Error("TENANCY binding is missing")
  return env.TENANCY
}

const strictEnv = (): MetricsRouteEnv => ({ TENANCY: tenancy(), SETTINGS: env.SETTINGS })

async function reset(): Promise<void> {
  const db = tenancy()
  await db.prepare("DELETE FROM channel_bindings").bind().run()
  await db.prepare("DELETE FROM agents").bind().run()
  await db.prepare("DELETE FROM tenants").bind().run()
  for (const name of [GLOBAL, agentSettingsName(A), agentSettingsName(B)]) {
    await runInDurableObject(settings(name), async (_instance, state) => state.storage.deleteAll())
  }
}

beforeEach(reset)

async function register(agent: AgentRef): Promise<void> {
  const db = tenancy()
  await db.prepare("INSERT OR IGNORE INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(agent.tenantID, "team-" + agent.tenantID, agent.tenantID, 1).run()
  await db.prepare("INSERT OR IGNORE INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(agent.agentID, agent.tenantID, agent.agentID, 1).run()
}

async function seedMetric(name: string, metric: string, value: number): Promise<void> {
  const response = await settings(name).fetch("https://settings/metrics", {
    method: "POST", body: JSON.stringify({ name: metric, value }),
  })
  expect(response.status).toBe(200)
}

describe("strict-tenancy operator metrics", () => {
  it("aggregates counters across per-agent Settings DOs instead of only the global DO", async () => {
    await register(A)
    await register(B)
    await seedMetric(agentSettingsName(A), "quota.storage_rejected", 2)
    await seedMetric(agentSettingsName(B), "quota.storage_rejected", 3)
    await seedMetric(agentSettingsName(B), "quota.unavailable", 1)
    await seedMetric(GLOBAL, "quota.storage_rejected", 99)

    const totals = await collectMetrics(strictEnv(), today())
    expect(totals.metrics).toEqual({ "quota.storage_rejected": 5, "quota.unavailable": 1 })
    expect(totals.sources).toEqual([agentSettingsName(A), agentSettingsName(B)])
    expect(totals.failures).toEqual([])
    expect(totals.rejectedAgents).toBe(0)
  })

  it("reports an unreadable source without folding it into zeroes or hiding readable sources", async () => {
    await register(A)
    await register(B)
    await seedMetric(agentSettingsName(A), "quota.storage_rejected", 4)
    const deps = {
      settings: (agent: AgentRef): SettingsHandle => ({
        fetch: async () => {
          if (agent.agentID === B.agentID) throw new Error("settings unavailable")
          return settings(agentSettingsName(agent)).fetch("https://settings/metrics")
        },
      }),
    }
    const totals = await collectMetrics(strictEnv(), today(), deps)
    expect(totals.metrics).toEqual({ "quota.storage_rejected": 4 })
    expect(totals.sources).toEqual([agentSettingsName(A)])
    expect(totals.failures).toEqual([{
      agent: B, settings: agentSettingsName(B), error: "settings unavailable",
    }])
  })

  it("rejects malformed counters from one source as an explicit failure", async () => {
    await register(A)
    const deps = {
      listAgents: async () => ({ agents: [A], rejected: 0 }),
      settings: (): SettingsHandle => ({
        fetch: async () => Response.json({ metrics: { "quota.unavailable": -1 } }),
      }),
    }
    const totals = await collectMetrics(strictEnv(), today(), deps)
    expect(totals.metrics).toEqual({})
    expect(totals.failures[0]?.error).toContain("not a finite nonnegative number")
  })

  it("sums readable sources and exposes failures from the operator route", async () => {
    await register(A)
    await register({ tenantID: "tenant-a", agentID: "unsafe agent" })
    await seedMetric(agentSettingsName(A), "quota.unavailable", 6)
    expect((await enumerateAgents(strictEnv())).rejected).toBe(1)
    const response = await SELF.fetch("https://harness.test/api/metrics", {
      headers: { authorization: "Bearer test-token" },
    })
    expect(response.status).toBe(200)
    const body = await response.json() as { date: string; metrics: Record<string, number>; sources: number; rejectedAgents: number; failures: unknown[] }
    expect(body.date).toBe(today())
    expect(body.metrics).toEqual({ "quota.unavailable": 6 })
    expect(body.sources).toBe(1)
    expect(body.rejectedAgents).toBe(1)
    expect(body.failures).toEqual([])
  })
})
