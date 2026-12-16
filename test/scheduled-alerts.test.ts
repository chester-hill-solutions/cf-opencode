import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import worker from "../src/index"
import type { Env } from "../src/env"
import { ALERT_SOURCE_LIMIT, AlertSourceLimitError } from "../src/alert-aggregation"
import type { AgentRef, TenancyDatabase } from "../src/tenancy"
import { agentSettingsName } from "../src/vault"

/**
 * R1-8.1b: the scheduled alert check aggregates every registered agent, keeps
 * the mark-driven dedupe of the threshold alerts, and escalates a partial read
 * once instead of folding the unreadable source into zeroes.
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

/** Strict: D1 bound, no explicit legacy window (the test config sets one). */
const strictEnv = (extra: Partial<Env> = {}): Env =>
  ({ ...env, ALERT_CHANNEL: "C_ALERTS", ESCALATION_CHANNEL: "C_ESCALATION", ...extra }) as unknown as Env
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
afterEach(() => vi.unstubAllGlobals())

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

interface SlackPost { channel: string; text: string }

/** Intercept Slack only; Settings DO calls are methods on the stub, not fetch. */
function slackSpy(): SlackPost[] {
  const posts: SlackPost[] = []
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    expect(url.origin).toBe("https://slack.com")
    posts.push(JSON.parse(String(init?.body)) as SlackPost)
    return Response.json({ ok: true })
  })
  return posts
}

async function runScheduled(target: Env): Promise<void> {
  const pending: Promise<unknown>[] = []
  await worker.scheduled({} as ScheduledController, target, {
    waitUntil: (task: Promise<unknown>) => { pending.push(task) },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext)
  await Promise.all(pending)
}

async function runCheck(target: Env): Promise<{ status: number; body: { date: string; alerts: Array<{ name: string; value: number }> } }> {
  const response = await worker.fetch(new Request("https://harness.test/api/alerts/check", {
    method: "POST",
    headers: { authorization: "Bearer test-token" },
  }), target, { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext)
  return { status: response.status, body: await response.json() as { date: string; alerts: Array<{ name: string; value: number }> } }
}

async function marks(): Promise<Record<string, number>> {
  return runInDurableObject(settings(GLOBAL), async (_instance, state) => {
    const prefix = `alertMark:${today()}:`
    const stored = await state.storage.list<number>({ prefix })
    return Object.fromEntries([...stored].map(([key, value]) => [key.slice(prefix.length), value]))
  })
}

async function storedMetrics(): Promise<Record<string, number>> {
  const response = await settings(GLOBAL).fetch("https://settings/metrics")
  return ((await response.json()) as { metrics: Record<string, number> }).metrics
}

describe("scheduled alert check", () => {
  it("fires one alert per crossed threshold across two agents, then nothing new", async () => {
    await register(A)
    await register(B)
    await seed(agentSettingsName(A), { metrics: { "turn.failed": 2 }, spendUSD: 1.5, budgetUSD: 1 })
    await seed(agentSettingsName(B), { metrics: { "turn.failed": 3 }, spendUSD: 0.25, budgetUSD: 1 })
    const posts = slackSpy()

    await runScheduled(strictEnv())
    // turn.failed is summed across agents; the budget is one tenant-level
    // alert from the summed spend (1.75) against the summed budget (2).
    expect(posts.map((post) => post.channel)).toEqual(["C_ALERTS", "C_ESCALATION"])
    expect(posts[0]?.text).toContain("Failed turns: 5 today")
    expect(posts[1]?.text).toContain("Daily spend $1.7500 of $2")
    expect(await marks()).toEqual({ "turn.failed": 5, budget: 1.75 })

    await runScheduled(strictEnv())
    expect(posts).toHaveLength(2)
    expect(await marks()).toEqual({ "turn.failed": 5, budget: 1.75 })
  })

  it("evaluates the healthy sources after one fails, and escalates once", async () => {
    await register(A)
    await register(B)
    // A negative counter makes A's whole source unreadable, never a smaller total.
    await seed(agentSettingsName(A), { metrics: { "turn.failed": -5 } })
    await seed(agentSettingsName(B), { metrics: { "turn.failed": 7 } })
    const posts = slackSpy()

    const first = await runCheck(strictEnv())
    expect(first.status).toBe(200)
    expect(first.body.alerts).toEqual([{ name: "turn.failed", message: "Failed turns: 7 today", value: 7, severity: "notice" }])
    expect(posts.map((post) => post.channel)).toEqual(["C_ALERTS", "C_ESCALATION"])
    expect(posts[1]?.text).toContain(agentSettingsName(A))
    expect(posts[1]?.text).toContain("1 alert source unreadable")
    expect(await marks()).toEqual({ "turn.failed": 7 })
    expect(await storedMetrics()).toMatchObject({ "alert.source.failed": 1 })

    const second = await runCheck(strictEnv())
    expect(second.body.alerts).toEqual([])
    expect(posts).toHaveLength(2)
    expect(await storedMetrics()).toMatchObject({ "alert.source.failed": 1 })

    // A larger failure set is a new high-water mark, like a growing counter.
    await runInDurableObject(settings(agentSettingsName(B)), async (_instance, state) => state.storage.deleteAll())
    await seed(agentSettingsName(B), { metrics: { "turn.failed": -1 } })
    const third = await runCheck(strictEnv())
    expect(third.body.alerts).toEqual([])
    expect(posts).toHaveLength(3)
    expect(posts[2]?.text).toContain("2 alert sources unreadable")
    expect(await storedMetrics()).toMatchObject({ "alert.source.failed": 2 })
  })

  it("never falls back to the legacy global DO", async () => {
    await register(A)
    await seed(agentSettingsName(A), { metrics: { "turn.failed": 100 }, spendUSD: 99, budgetUSD: 1000 })
    await seed(GLOBAL, { metrics: { "turn.failed": 2 }, spendUSD: 3, budgetUSD: 10 })
    const posts = slackSpy()

    const result = await runCheck(strictEnv())
    expect(result.body.alerts).toEqual([{ name: "turn.failed", message: "Failed turns: 100 today", value: 100, severity: "notice" }])
    expect(posts).toHaveLength(1)
    expect(posts[0]?.text).toContain("Failed turns: 100 today")
    expect(await marks()).toEqual({ "turn.failed": 100 })
    expect(await storedMetrics()).toEqual({ "turn.failed": 2 })
  })

  it("evaluates quota alerts without a request body across agent DOs and dedupes them", async () => {
    await register(A)
    await register(B)
    await seed(agentSettingsName(A), {
      metrics: {
        "quota.rejected": 2, "quota.blocked": 1, "quota.stopped": 1,
        "quota.storage_rejected": 1, "quota.lease.stop_failed": 1,
      },
    })
    await seed(agentSettingsName(B), { metrics: { "quota.unavailable": 3 } })
    const posts = slackSpy()

    const first = await runCheck(strictEnv())
    expect(first.status).toBe(200)
    const severity = Object.fromEntries(first.body.alerts.map((alert) => [alert.name, (alert as { severity?: string }).severity]))
    expect(severity).toMatchObject({
      "quota.rejected": "notice",
      "quota.blocked": "notice",
      "quota.stopped": "escalation",
      "quota.storage_rejected": "escalation",
      "quota.lease.stop_failed": "escalation",
      "quota.unavailable": "escalation",
    })
    expect(posts.filter((post) => post.channel === "C_ESCALATION")).toHaveLength(4)
    expect(posts.filter((post) => post.channel === "C_ALERTS")).toHaveLength(2)

    const listed = await SELF.fetch(`https://harness.test/api/alerts?date=${today()}`, {
      headers: { authorization: "Bearer test-token" },
    })
    expect(listed.status).toBe(200)
    const listedBody = await listed.json() as { alerts: Array<{ name: string }> }
    expect(listedBody.alerts.map((alert) => alert.name)).toEqual(expect.arrayContaining(Object.keys(severity)))

    const second = await runCheck(strictEnv())
    expect(second.body.alerts).toEqual([])
    expect(posts).toHaveLength(6)
  })

  it("evaluates the Settings DO alert route when no body is supplied", async () => {
    await seed(GLOBAL, { metrics: { "quota.rejected": 1 } })
    const response = await settings(GLOBAL).fetch("https://settings/alerts/check", { method: "POST" })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ alerts: [] })
  })

  it("fails visibly when the registry exceeds the fan-out cap", async () => {
    await register(A)
    const db = tenancy()
    for (let index = 0; index < ALERT_SOURCE_LIMIT; index++) {
      await db.prepare("INSERT OR IGNORE INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
        .bind("cap-agent-" + index, A.tenantID, "cap-agent-" + index, 1).run()
    }
    slackSpy()
    await expect(runCheck(strictEnv())).rejects.toBeInstanceOf(AlertSourceLimitError)
  })

  it("logs a failed escalation post and keeps the run healthy", async () => {
    await register(A)
    await seed(agentSettingsName(A), { metrics: { "turn.failed": -5 } })
    slackSpy()
    const lines: string[] = []
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "))
    })
    try {
      const target = strictEnv()
      // postAlert reads the escalation channel outside its own try/catch.
      Object.defineProperty(target, "ESCALATION_CHANNEL", {
        configurable: true,
        get() { throw new Error("escalation channel unavailable") },
      })
      const result = await runCheck(target)
      expect(result.status).toBe(200)
      // The counter is reserved even though delivery failed: a retry stays quiet.
      expect(await storedMetrics()).toMatchObject({ "alert.source.failed": 1 })
      const events = lines.flatMap((line) => {
        try { return [JSON.parse(line) as { event?: string; error?: string }] } catch { return [] }
      })
      const escalation = events.find((entry) => entry.event === "alert.source.escalation_failed")
      expect(escalation).toMatchObject({ failed: 1 })
      expect(lines.join(" ")).not.toContain("escalation channel unavailable")
    } finally {
      log.mockRestore()
    }
  })
})
