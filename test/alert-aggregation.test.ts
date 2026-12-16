import { beforeEach, describe, expect, it } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import {
  ALERT_SOURCE_LIMIT,
  AlertSourceLimitError,
  collectAlertSources,
  type AlertAggregationDeps,
  type AlertSourceEnv,
} from "../src/alert-aggregation"
import { enumerateAgents, listAgents, selectAgents, type AgentRef, type TenancyDatabase } from "../src/tenancy"
import { agentSettingsName, type SettingsHandle } from "../src/vault"

/**
 * R1-8.1a: the alert fan-out reads one Settings DO per registered agent and
 * never folds a failed read into zeroes. In strict mode the global DO is a
 * recorded residual, not a source: the default agent holds the backfilled copy
 * of its counters, so adding both would double count.
 */

const A: AgentRef = { tenantID: "tenant-a", agentID: "agent-a" }
const B: AgentRef = { tenantID: "tenant-b", agentID: "agent-b" }
const GLOBAL = "global"

const settings = (name: string) => env.SETTINGS.getByName(name)
const today = () => new Date().toISOString().slice(0, 10)

function tenancy(): TenancyDatabase {
  if (!env.TENANCY) throw new Error("TENANCY binding is missing from the worker test environment")
  return env.TENANCY
}

const strictEnv = (): AlertSourceEnv => ({ TENANCY: tenancy(), SETTINGS: env.SETTINGS })

function pathOf(input: Request | string | URL): string {
  return new URL(input instanceof Request ? input.url : String(input)).pathname
}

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

interface Seed {
  metrics?: Record<string, number>
  spendUSD?: number
  budgetUSD?: number
}

async function seed(name: string, values: Seed): Promise<void> {
  const handle = settings(name)
  for (const [metric, counter] of Object.entries(values.metrics ?? {})) {
    const response = await handle.fetch("https://settings/metrics", {
      method: "POST", body: JSON.stringify({ name: metric, value: counter }),
    })
    expect(response.status).toBe(200)
  }
  if (values.spendUSD !== undefined) {
    const response = await handle.fetch("https://settings/usage", {
      method: "POST", body: JSON.stringify({ conversationID: "conv-1", date: today(), costUSD: values.spendUSD }),
    })
    expect(response.status).toBe(200)
  }
  if (values.budgetUSD !== undefined) {
    const response = await handle.fetch("https://settings/put", {
      method: "POST", body: JSON.stringify({ dailyBudgetUSD: values.budgetUSD }),
    })
    expect(response.status).toBe(200)
  }
}

function fakeDatabase(rows: Array<{ id: string; tenant_id: string }> | Error): TenancyDatabase {
  return {
    prepare() {
      if (rows instanceof Error) throw rows
      return {
        bind: () => ({
          first: async <T>() => null as T | null,
          run: async () => ({}),
          all: async <T>() => ({ results: rows as unknown as T[] }),
        }),
      }
    },
  }
}

function stubSettings(onRead: () => void): (agent: AgentRef) => SettingsHandle {
  return () => ({
    fetch: async (input: Request | string | URL) => {
      onRead()
      const path = pathOf(input)
      if (path === "/metrics") return Response.json({ date: today(), metrics: { "turn.failed": 1 } })
      if (path === "/usage/today") return Response.json({ date: today(), costUSD: 1 })
      return Response.json({ dailyBudgetUSD: 1 })
    },
  })
}

const manyAgents = (count: number): AgentRef[] =>
  Array.from({ length: count }, (_, index) => ({ tenantID: "tenant-many", agentID: "agent-" + index }))

describe("agent enumeration", () => {
  it("lists every registered agent in D1 order", async () => {
    await register(A)
    await register(B)
    expect(await listAgents(strictEnv())).toEqual([A, B])
  })

  it("counts rows that cannot address a Settings DO instead of dropping them silently", async () => {
    await register(A)
    await register({ tenantID: "tenant-a", agentID: "unsafe agent" })
    await register(B)
    await seed(agentSettingsName(A), { metrics: { "turn.failed": 2 } })
    await seed(agentSettingsName(B), { metrics: { "turn.failed": 3 } })

    const selected = await enumerateAgents(strictEnv())
    expect(selected.agents).toEqual([A, B])
    expect(selected.rejected).toBe(1)
    expect(await listAgents(strictEnv())).toEqual([A, B])

    const result = await collectAlertSources(strictEnv())
    expect(result.sources).toEqual([agentSettingsName(A), agentSettingsName(B)])
    expect(result.rejectedAgents).toBe(1)
    expect(result.metrics).toEqual({ "turn.failed": 5 })
  })

  it("deduplicates repeated rows", async () => {
    const row = (agent: AgentRef) => ({ id: agent.agentID, tenant_id: agent.tenantID })
    expect(selectAgents([A, A, B])).toEqual({ agents: [A, B], rejected: 0 })
    expect(await listAgents({ TENANCY: fakeDatabase([row(A), row(A), row(B)]) })).toEqual([A, B])
  })

  it("surfaces a D1 failure instead of returning an empty list", async () => {
    await expect(listAgents({ TENANCY: fakeDatabase(new Error("d1 unavailable")) })).rejects.toThrow("d1 unavailable")
    await expect(collectAlertSources(strictEnv(), {
      listAgents: async () => { throw new Error("d1 down") },
    })).rejects.toThrow("d1 down")
  })

  it("fails instead of returning an empty registry when D1 is missing", async () => {
    await expect(listAgents({})).rejects.toThrow(/TENANCY/)
  })
})

describe("strict aggregation", () => {
  it("sums two agents exactly", async () => {
    await register(A)
    await register(B)
    await seed(agentSettingsName(A), { metrics: { "turn.failed": 2, "settlement.expired": 1 }, spendUSD: 1.5, budgetUSD: 10 })
    await seed(agentSettingsName(B), { metrics: { "turn.failed": 3, "container.recycled": 4 }, spendUSD: 0.25, budgetUSD: 5 })

    const result = await collectAlertSources(strictEnv())
    expect(result.metrics).toEqual({ "turn.failed": 5, "settlement.expired": 1, "container.recycled": 4 })
    expect(result.spendUSD).toBe(1.75)
    expect(result.budgetUSD).toBe(15)
    expect(result.sources).toEqual([agentSettingsName(A), agentSettingsName(B)])
    expect(result.failures).toEqual([])
    expect(result.rejectedAgents).toBe(0)
    expect(result.residual).toEqual([GLOBAL])
  })

  it("does not double an agent listed twice", async () => {
    await register(A)
    await seed(agentSettingsName(A), { metrics: { "turn.failed": 2 }, spendUSD: 1, budgetUSD: 3 })
    const once = await collectAlertSources(strictEnv())
    const twice = await collectAlertSources(strictEnv(), { listAgents: async () => ({ agents: [A, A], rejected: 0 }) })
    expect(twice.metrics).toEqual(once.metrics)
    expect(twice.spendUSD).toBe(once.spendUSD)
    expect(twice.budgetUSD).toBe(once.budgetUSD)
    expect(twice.sources).toEqual(once.sources)
  })

  it("records an unavailable agent and still returns the readable ones", async () => {
    await register(A)
    await register(B)
    await seed(agentSettingsName(B), { metrics: { "turn.failed": 7 }, spendUSD: 2, budgetUSD: 4 })
    const deps: AlertAggregationDeps = {
      settings: (agent) => agent.agentID === A.agentID
        ? { fetch: async () => { throw new Error("A unavailable") } }
        : settings(agentSettingsName(agent)),
    }
    const result = await collectAlertSources(strictEnv(), deps)
    expect(result.metrics).toEqual({ "turn.failed": 7 })
    expect(result.spendUSD).toBe(2)
    expect(result.budgetUSD).toBe(4)
    expect(result.sources).toEqual([agentSettingsName(B)])
    expect(result.failures.map((failure) => failure.agent)).toEqual([A])
    expect(result.failures[0]?.error).toMatch(/A unavailable/)
  })

  it("treats a negative counter as an unreadable agent, not a smaller total", async () => {
    await register(A)
    await register(B)
    await seed(agentSettingsName(A), { metrics: { "turn.failed": -5 } })
    await seed(agentSettingsName(B), { metrics: { "turn.failed": 7 } })

    const result = await collectAlertSources(strictEnv())
    expect(result.metrics).toEqual({ "turn.failed": 7 })
    expect(result.sources).toEqual([agentSettingsName(B)])
    expect(result.failures.map((failure) => failure.agent)).toEqual([A])
    expect(result.failures[0]?.error).toMatch(/turn\.failed is not a finite nonnegative number/)
  })

  it("never reads the global DO in strict mode", async () => {
    await register(A)
    await seed(GLOBAL, { metrics: { "turn.failed": 100 }, spendUSD: 99, budgetUSD: 1000 })
    await seed(agentSettingsName(A), { metrics: { "turn.failed": 2 }, spendUSD: 1, budgetUSD: 10 })

    const result = await collectAlertSources(strictEnv())
    expect(result.metrics).toEqual({ "turn.failed": 2 })
    expect(result.spendUSD).toBe(1)
    expect(result.budgetUSD).toBe(10)
    expect(result.sources).toEqual([agentSettingsName(A)])
    expect(result.residual).toEqual([GLOBAL])
  })
})

describe("fan-out limits", () => {
  it("runs exactly at the cap and fails visibly above it", async () => {
    let reads = 0
    const atCap = await collectAlertSources(strictEnv(), {
      listAgents: async () => ({ agents: manyAgents(ALERT_SOURCE_LIMIT), rejected: 0 }),
      settings: stubSettings(() => { reads += 1 }),
    })
    expect(atCap.sources).toHaveLength(ALERT_SOURCE_LIMIT)
    expect(atCap.metrics["turn.failed"]).toBe(ALERT_SOURCE_LIMIT)
    expect(atCap.spendUSD).toBe(ALERT_SOURCE_LIMIT)
    expect(atCap.budgetUSD).toBe(ALERT_SOURCE_LIMIT)

    reads = 0
    const error = await collectAlertSources(strictEnv(), {
      listAgents: async () => ({ agents: manyAgents(ALERT_SOURCE_LIMIT + 1), rejected: 0 }),
      settings: stubSettings(() => { reads += 1 }),
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(AlertSourceLimitError)
    expect((error as AlertSourceLimitError).agentCount).toBe(ALERT_SOURCE_LIMIT + 1)
    expect(reads).toBe(0)
  })

  it("bounds the agent reads in flight", async () => {
    let active = 0
    let peak = 0
    const slow = (): SettingsHandle => ({
      fetch: async (input) => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 0))
        active -= 1
        const path = pathOf(input)
        if (path === "/metrics") return Response.json({ date: today(), metrics: {} })
        if (path === "/usage/today") return Response.json({ date: today(), costUSD: 0 })
        return Response.json({ dailyBudgetUSD: 0 })
      },
    })

    const result = await collectAlertSources(strictEnv(), {
      listAgents: async () => ({ agents: manyAgents(7), rejected: 0 }),
      settings: slow,
      concurrency: 2,
    })
    expect(result.sources).toHaveLength(7)
    // Two agents at a time, each with at most three Settings requests.
    expect(peak).toBeLessThanOrEqual(6)
  })
})


describe("strict-tenancy operator metrics route", () => {
  it("aggregates counters across per-agent Settings DOs instead of only the global DO", async () => {
    await register(A)
    await register(B)
    await seed(agentSettingsName(A), { metrics: { "quota.storage_rejected": 2 } })
    await seed(agentSettingsName(B), { metrics: { "quota.storage_rejected": 3, "quota.unavailable": 1 } })
    await seed(GLOBAL, { metrics: { "quota.storage_rejected": 99 } })
    const response = await SELF.fetch("https://harness.test/api/metrics", {
      headers: { authorization: "Bearer test-token" },
    })
    expect(response.status).toBe(200)
    const body = await response.json() as { date: string; metrics: Record<string, number>; sources: number; rejectedAgents: number; failures: unknown[] }
    expect(body.date).toBe(new Date().toISOString().slice(0, 10))
    expect(body.metrics).toEqual({ "quota.storage_rejected": 5, "quota.unavailable": 1 })
    expect(body.sources).toBe(2)
    expect(body.rejectedAgents).toBe(0)
    expect(body.failures).toEqual([])
  })

  it("reads the requested UTC day from every agent DO", async () => {
    await register(A)
    await register(B)
    const past = "2026-01-02"
    for (const [agent, value] of [[A, 2], [B, 3]] as const) {
      await runInDurableObject(settings(agentSettingsName(agent)), async (_instance, state) => {
        await state.storage.put(`metric:${past}:quota.storage_rejected`, value)
        await state.storage.put(`metric:${today()}:quota.storage_rejected`, 99)
      })
    }
    await seed(GLOBAL, { metrics: { "quota.storage_rejected": 50 } })
    const response = await SELF.fetch(`https://harness.test/api/metrics?date=${past}`, {
      headers: { authorization: "Bearer test-token" },
    })
    expect(response.status).toBe(200)
    const body = await response.json() as { date: string; metrics: Record<string, number> }
    expect(body.date).toBe(past)
    expect(body.metrics).toEqual({ "quota.storage_rejected": 5 })
  })
})
