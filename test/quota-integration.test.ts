import { env, runInDurableObject, SELF } from "cloudflare:test"
import { beforeAll, beforeEach, describe, expect, it } from "vitest"
// @ts-expect-error SQL text asset applied by the test harness
import quotaMigration from "../migrations/0005_tenancy_quota.sql?raw"
// @ts-expect-error SQL text asset applied by the test harness
import quotaIntegrationMigration from "../migrations/0006_quota_integration.sql?raw"
import { applyMigration } from "./helpers/tenancy-schema"
import type { QuotaDatabase } from "../src/tenancy-quota-integration"
import {
  acquireQuotaLease,
  setAccountQuotaPolicy,
  setAgentQuotaPolicy,
  setTenantQuotaPolicy,
} from "../src/tenancy-quota"
import {
  preflightQuotaAdmission,
  releaseQuotaStorageObject,
  releaseQuotaUsageHold,
  reserveQuotaStorageWrite,
  reserveQuotaUsageHold,
  syncQuotaUsageDaily,
} from "../src/tenancy-quota-integration"
import { agentSettingsName } from "../src/vault"
import { ConversationCheckpoints } from "../src/conversation/checkpoints"
import { ConversationStore } from "../src/state"
import { issueTestTenantKey, tenantKeyScope } from "./helpers/tenant-api-key"

const d1 = () => env.TENANCY as unknown as D1Database
const db = () => env.TENANCY as unknown as QuotaDatabase
const ORIGIN = "https://harness.test"
const NOW = 1_800_000_000_000

async function cleanup() {
  for (const table of [
    "quota_storage_objects", "quota_usage_holds", "quota_usage_daily",
    "container_minute_intervals", "quota_leases", "agent_quota_policies",
    "tenant_quota_policies", "account_quota_policies", "channel_bindings", "agents", "tenants",
  ]) await d1().prepare(`DELETE FROM ${table}`).bind().run()
}

async function seed() {
  for (const [tenant, team] of [["ten-a", "TEAM-A"], ["ten-b", "TEAM-B"]] as const) {
    await d1().prepare("INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(tenant, team, tenant, NOW).run()
  }
  for (const [agent, tenant] of [["ag-a1", "ten-a"], ["ag-a2", "ten-a"], ["ag-b1", "ten-b"]] as const) {
    await d1().prepare("INSERT INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(agent, tenant, agent, NOW).run()
  }
  await setAccountQuotaPolicy(db(), { maxContainers: 10 }, { now: NOW })
  await setTenantQuotaPolicy(db(), "ten-a", { maxContainers: 4 }, { now: NOW })
  await setTenantQuotaPolicy(db(), "ten-b", { maxContainers: 4 }, { now: NOW })
}

beforeAll(async () => {
  const target = d1() as unknown as Parameters<typeof applyMigration>[0]
  await applyMigration(target, quotaMigration)
  await applyMigration(target, quotaIntegrationMigration)
})

beforeEach(async () => {
  await cleanup()
  await seed()
})

async function settingsAcquire(agent: { tenantID: string; agentID: string }, id: string, ttlMs = 600_000) {
  return env.SETTINGS.getByName(agentSettingsName(agent)).fetch("https://settings/leases/acquire", {
    method: "POST", body: JSON.stringify({ id, ttlMs }),
  })
}

function bearer(token: string, method = "GET", body?: unknown): RequestInit {
  return {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

async function call(path: string, init: RequestInit): Promise<Response> {
  return SELF.fetch(ORIGIN + path, init)
}

type QueueState = {
  queue: Array<{ lastError?: string; blocked?: Record<string, unknown> }>
  blocked?: Record<string, unknown>
  turns: Array<{ blocked?: Record<string, unknown> }>
  phase?: string
}

async function drainQueuedQuotaConversation(key: string): Promise<{ drained: boolean; state?: QueueState }> {
  return runInDurableObject(env.CONVERSATION.getByName(key), async (instance, runtime) => {
    await runtime.storage.put("state", {
      phase: "queued", seen: [], pending: {},
      queue: [{
        id: "q1", enqueuedAt: Date.now() - 1000, source: "http", text: "queued",
        turnID: "turn_q1", attempts: 0, nextAttemptAt: 0,
      }],
      turns: [{ id: "turn_q1", state: "queued", acceptedAt: Date.now() - 1000, delivery: "queue", digest: "d" }],
    })
    const internal = instance as unknown as { admissions: { drainQueue(): Promise<boolean> } }
    const drained = await internal.admissions.drainQueue()
    return { drained, state: await runtime.storage.get<QueueState>("state") }
  })
}

describe("R1-8b lease authority through Settings", () => {
  it("delegates all lease routes to D1 and enforces agent/tenant/account caps", async () => {
    await setAccountQuotaPolicy(db(), { maxContainers: 3 }, { now: NOW })
    await setTenantQuotaPolicy(db(), "ten-a", { maxContainers: 2 }, { now: NOW })
    await setAgentQuotaPolicy(db(), { tenantID: "ten-a", agentID: "ag-a1", maxContainers: 1 }, { now: NOW })
    const a1 = { tenantID: "ten-a", agentID: "ag-a1" }
    const a2 = { tenantID: "ten-a", agentID: "ag-a2" }
    const b1 = { tenantID: "ten-b", agentID: "ag-b1" }
    expect((await settingsAcquire(a1, "l1")).status).toBe(200)
    const agentFull = await settingsAcquire(a1, "l2")
    expect(agentFull.status).toBe(429)
    expect(await agentFull.json()).toMatchObject({
      code: "quota_exceeded", quota: { limit: "containers", scope: "agent", used: 1, max: 1 },
    })
    expect((await settingsAcquire(a2, "l3")).status).toBe(200)
    const tenantFull = await settingsAcquire(a2, "l4")
    expect(tenantFull.status).toBe(429)
    expect(await tenantFull.json()).toMatchObject({ quota: { limit: "containers", scope: "tenant", used: 2, max: 2 } })
    expect((await settingsAcquire(b1, "l5")).status).toBe(200)
    const accountFull = await settingsAcquire(b1, "l6")
    expect(accountFull.status).toBe(429)
    expect(await accountFull.json()).toMatchObject({ quota: { limit: "containers", scope: "account", used: 3, max: 3 } })
    const stored = await runInDurableObject(env.SETTINGS.getByName(agentSettingsName(a1)), async (_i, rt) =>
      rt.storage.list({ prefix: "lease:" }))
    expect(stored.size).toBe(0)
    const release = await env.SETTINGS.getByName(agentSettingsName(a1)).fetch("https://settings/leases/release", {
      method: "POST", body: JSON.stringify({ id: "l1" }),
    })
    expect(release.status).toBe(200)
    expect(await release.json()).toEqual({ ok: true, released: true })
  })

  it("serializes concurrent Settings lease acquires against the tenant cap", async () => {
    await setTenantQuotaPolicy(db(), "ten-a", { maxContainers: 2 }, { now: NOW })
    const responses = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      settingsAcquire({ tenantID: "ten-a", agentID: index % 2 ? "ag-a1" : "ag-a2" }, `race-${index}`)))
    expect(responses.filter(response => response.status === 200)).toHaveLength(2)
    const refused = await Promise.all(responses.filter(response => response.status === 429).map(response => response.json()))
    expect(refused).toHaveLength(10)
    for (const body of refused) expect(body).toMatchObject({ code: "quota_exceeded", quota: { limit: "containers", scope: "tenant" } })
    const rows = await d1().prepare("SELECT COUNT(*) AS count FROM quota_leases WHERE tenant_id = 'ten-a'")
      .first<{ count: number }>()
    expect(rows?.count).toBe(2)
  })

  it("attributes tenant-cap refusals to tenant when one agent holds every slot", async () => {
    await setTenantQuotaPolicy(db(), "ten-a", { maxContainers: 2 }, { now: NOW })
    const agent = { tenantID: "ten-a", agentID: "ag-a1" }
    expect((await settingsAcquire(agent, "l1")).status).toBe(200)
    expect((await settingsAcquire(agent, "l2")).status).toBe(200)
    const refused = await settingsAcquire(agent, "l3")
    expect(refused.status).toBe(429)
    expect(await refused.json()).toMatchObject({
      code: "quota_exceeded", quota: { limit: "containers", scope: "tenant", used: 2, max: 2 },
    })
    expect(await preflightQuotaAdmission(db(), { tenantID: "ten-a", agentID: "ag-a1" })).toMatchObject({
      kind: "refused", refusal: { quota: { limit: "containers", scope: "tenant", used: 2, max: 2 } },
    })
  })

  it("fails closed when policy state is missing and blocks on legacy active leases during cutover", async () => {
    await d1().prepare("DELETE FROM account_quota_policies").bind().run()
    const unavailable = await settingsAcquire({ tenantID: "ten-a", agentID: "ag-a1" }, "l1")
    expect(unavailable.status).toBe(503)
    expect(await unavailable.json()).toMatchObject({ ok: false, code: "quota_unavailable" })
    await setAccountQuotaPolicy(db(), { maxContainers: 10 }, { now: NOW })
    const stub = env.SETTINGS.getByName(agentSettingsName({ tenantID: "ten-a", agentID: "ag-a1" }))
    await runInDurableObject(stub, async (_i, rt) => rt.storage.put("lease:old", Date.now() + 60_000))
    const cutover = await settingsAcquire({ tenantID: "ten-a", agentID: "ag-a1" }, "l1")
    expect(cutover.status).toBe(503)
    expect(await cutover.json()).toMatchObject({ code: "lease_cutover_pending" })
    await runInDurableObject(stub, async (_i, rt) => rt.storage.put("lease:old", Date.now() - 1))
    expect((await settingsAcquire({ tenantID: "ten-a", agentID: "ag-a1" }, "l1")).status).toBe(200)
    const remaining = await runInDurableObject(stub, async (_i, rt) => rt.storage.list({ prefix: "lease:" }))
    expect(remaining.size).toBe(0)
  })

  it("sweeps expired leases from the settings snapshot and meters their TTL", async () => {
    await setTenantQuotaPolicy(db(), "ten-a", { maxContainers: 1 }, { now: NOW })
    expect((await settingsAcquire({ tenantID: "ten-a", agentID: "ag-a1" }, "l1")).status).toBe(200)
    const row = await d1().prepare("SELECT expires_at, metered_until FROM quota_leases WHERE lease_id = 'l1'")
      .first<{ expires_at: number; metered_until: number }>()
    await d1().prepare("UPDATE quota_leases SET acquired_at = acquired_at - 600000, renewed_at = acquired_at, expires_at = ?1, metered_until = acquired_at WHERE lease_id = 'l1'")
      .bind(Date.now() - 1).run()
    expect(row).toBeTruthy()
    const snapshot = await env.SETTINGS.getByName(agentSettingsName({ tenantID: "ten-a", agentID: "ag-a1" }))
      .fetch("https://settings/leases")
    expect(snapshot.status).toBe(200)
    expect(await snapshot.json()).toMatchObject({ active: [] })
    expect((await settingsAcquire({ tenantID: "ten-a", agentID: "ag-a1" }, "l2")).status).toBe(200)
  })
})

describe("R1-8b admission and status routes", () => {
  it("refuses immediate admission with typed 429 before creating a turn or hold", async () => {
    await setAgentQuotaPolicy(db(), { tenantID: "ten-a", agentID: "ag-a1", maxContainers: 1 }, { now: NOW })
    await acquireQuotaLease(db(), { tenantID: "ten-a", agentID: "ag-a1", leaseID: "busy" })
    const key = "tenant:ten-a:agent:ag-a1:CA:quota-admit"
    const token = await issueTestTenantKey(env, tenantKeyScope("ten-a", "ag-a1"), [
      "conversations:read", "conversations:submit", "conversations:control", "usage:read",
    ])
    const response = await call(`/api/conversations/${encodeURIComponent(key)}/messages`, bearer(token, "POST", { text: "hello" }))
    expect(response.status).toBe(429)
    expect(await response.json()).toMatchObject({
      ok: false, code: "quota_exceeded", quota: { limit: "containers", scope: "agent", used: 1, max: 1 },
    })
    const state = await runInDurableObject(env.CONVERSATION.getByName(key), async (_i, rt) =>
      rt.storage.get<Record<string, unknown>>("state"))
    expect(state?.budgetReservation).toBeUndefined()
    expect(Array.isArray(state?.turns) ? state?.turns.length : 0).toBe(0)
    expect(state?.blocked).toMatchObject({ code: "quota_exceeded", limit: "containers" })
    const limits = await call("/api/limits", bearer(token))
    expect(limits.status).toBe(200)
    expect(await limits.json()).toMatchObject({
      tenantID: "ten-a", agentID: "ag-a1",
      limits: { containers: { agent: { used: 1, limit: 1 } } },
    })
    const usage = await call("/api/usage", bearer(token))
    expect(usage.status).toBe(200)
    const usageBody = await usage.json() as Record<string, unknown>
    expect(usageBody).toHaveProperty("limits")
    expect(usageBody).toHaveProperty("budgetUSD")
  })

  it("refuses tenant usage ceiling and treats unknown cost as a blocker", async () => {
    await setTenantQuotaPolicy(db(), "ten-a", {
      maxContainers: 4, usageUSDaily: 0.05, storageBytes: 1000, storageObjects: 4,
    }, { now: NOW })
    const preflight = await preflightQuotaAdmission(db(), {
      tenantID: "ten-a", agentID: "ag-a1", requestedUSD: 0.1,
    }, { now: NOW })
    expect(preflight).toMatchObject({
      kind: "refused",
      refusal: { code: "quota_exceeded", quota: { limit: "usage_usd", scope: "tenant", max: 0.05 } },
    })
    expect(await syncQuotaUsageDaily(db(), {
      tenantID: "ten-a", agentID: "ag-a1", day: new Date(NOW).toISOString().slice(0, 10),
      actualUSD: 0.01, unknown: true, unknownSourceIDs: ["provider-call-1"],
    }, { now: NOW })).toMatchObject({ kind: "ok" })
    await setTenantQuotaPolicy(db(), "ten-a", {
      maxContainers: 4, usageUSDaily: 100, storageBytes: 1000, storageObjects: 4,
    }, { now: NOW })
    const unknown = await preflightQuotaAdmission(db(), {
      tenantID: "ten-a", agentID: "ag-a1", requestedUSD: 0.1,
    }, { now: NOW })
    expect(unknown).toMatchObject({
      kind: "refused",
      refusal: { code: "quota_exceeded", quota: { limit: "usage_usd", scope: "tenant", unknown: true } },
    })
  })

  it("re-evaluates a queued dequeue and records a visible blocked state without dropping it", async () => {
    await setAgentQuotaPolicy(db(), { tenantID: "ten-a", agentID: "ag-a1", maxContainers: 1 }, { now: NOW })
    await acquireQuotaLease(db(), { tenantID: "ten-a", agentID: "ag-a1", leaseID: "busy" })
    const key = "tenant:ten-a:agent:ag-a1:CA:quota-queue"
    const result = await drainQueuedQuotaConversation(key)
    const state = result.state as QueueState
    expect(result.drained).toBe(false)
    expect(state.queue).toHaveLength(1)
    expect(state.queue[0]?.lastError).toMatch(/quota exceeded: containers/)
    expect(state.queue[0]?.blocked).toMatchObject({
      code: "quota_exceeded", limit: "containers", scope: "agent", state: "blocked",
      retryAt: expect.any(String),
    })
    expect(state.blocked).toMatchObject({ code: "quota_exceeded", limit: "containers" })
    expect(state.turns[0]?.blocked).toMatchObject({
      limit: "containers", retryAt: state.queue[0]?.blocked?.retryAt,
    })
    expect(state.phase).toBe("queued")
    const stub = env.CONVERSATION.getByName(key)
    const turnStatus = await runInDurableObject(stub, async (instance) =>
      instance.fetch(new Request("https://conversation/turns/turn_q1", { headers: { "x-conversation-key": key } })))
    expect(turnStatus.status).toBe(200)
    expect(await turnStatus.json()).toMatchObject({ turn: { blocked: { code: "quota_exceeded", limit: "containers" } } })
  })

  it("serializes tenant usage holds by reservation id and mirrors Settings usage", async () => {
    await setTenantQuotaPolicy(db(), "ten-a", { maxContainers: 4, usageUSDaily: 0.15 }, { now: NOW })
    const attempts = await Promise.all(["hold-a", "hold-b"].map(holdID => reserveQuotaUsageHold(db(), {
      holdID, tenantID: "ten-a", agentID: "ag-a1", amountUSD: 0.1,
    }, { now: Date.now() })))
    expect(attempts.filter(result => result.kind === "held")).toHaveLength(1)
    expect(attempts.filter(result => result.kind === "refused")).toHaveLength(1)
    const held = attempts.find(result => result.kind === "held")
    if (!held || held.kind !== "held") throw new Error("expected one usage hold")
    expect(await releaseQuotaUsageHold(db(), {
      holdID: held.holdID, tenantID: "ten-a", agentID: "ag-a1",
    })).toEqual({ kind: "released", released: true })
    expect(await reserveQuotaUsageHold(db(), {
      holdID: "hold-c", tenantID: "ten-a", agentID: "ag-a1", amountUSD: 0.1,
    }, { now: Date.now() })).toMatchObject({ kind: "held" })
    await setTenantQuotaPolicy(db(), "ten-a", { maxContainers: 4, usageUSDaily: 1 }, { now: NOW })
    const settings = env.SETTINGS.getByName(agentSettingsName({ tenantID: "ten-a", agentID: "ag-a1" }))
    const charge = await settings.fetch("https://settings/usage", {
      method: "POST", body: JSON.stringify({
        conversationID: "usage-sync", date: new Date().toISOString().slice(0, 10), costUSD: 0.45,
      }),
    })
    expect(charge.status).toBe(200)
    await setTenantQuotaPolicy(db(), "ten-a", { maxContainers: 4, usageUSDaily: 0.5 }, { now: NOW })
    const refused = await preflightQuotaAdmission(db(), {
      tenantID: "ten-a", agentID: "ag-a1", requestedUSD: 0.1,
    }, { now: Date.now() })
    expect(refused).toMatchObject({
      kind: "refused", refusal: { quota: { limit: "usage_usd", scope: "tenant", max: 0.5 } },
    })
    const limits = await call("/api/limits?tenantID=ten-a&agentID=ag-a1", bearer("test-token"))
    expect(limits.status).toBe(200)
    expect(await limits.json()).toMatchObject({ limits: { usage_usd: { actualUSD: 0.45, limitUSD: 0.5 } } })
  })

  it("reserves storage atomically and refuses projected overruns before commit", async () => {
    await setTenantQuotaPolicy(db(), "ten-a", {
      maxContainers: 4, storageBytes: 10, storageObjects: 2,
    }, { now: NOW })
    expect(await reserveQuotaStorageWrite(db(), {
      tenantID: "ten-a", agentID: "ag-a1", objectKey: "tenants/ten-a/a", bytes: 6,
    }, { now: NOW })).toMatchObject({ kind: "allowed" })
    const refused = await reserveQuotaStorageWrite(db(), {
      tenantID: "ten-a", agentID: "ag-a1", objectKey: "tenants/ten-a/b", bytes: 5,
    }, { now: NOW })
    expect(refused).toMatchObject({
      kind: "refused",
      refusal: { code: "quota_exceeded", quota: { limit: "storage", metric: "bytes", used: 11, max: 10 } },
    })
    const rows = await d1().prepare("SELECT object_key FROM quota_storage_objects").all<{ object_key: string }>()
    expect(rows.results.map(row => row.object_key)).toEqual(["tenants/ten-a/a"])
    await releaseQuotaStorageObject(db(), "tenants/ten-a/a")
    expect(await reserveQuotaStorageWrite(db(), {
      tenantID: "ten-a", agentID: "ag-a1", objectKey: "tenants/ten-a/b", bytes: 5,
    }, { now: NOW })).toMatchObject({ kind: "allowed" })
    const admission = await preflightQuotaAdmission(db(), {
      tenantID: "ten-a", agentID: "ag-a1",
    }, { now: NOW })
    expect(admission.kind).toBe("allowed")
  })

  it("refuses a checkpoint write over the storage ceiling before any R2 commit", async () => {
    await setTenantQuotaPolicy(db(), "ten-a", {
      maxContainers: 4, storageBytes: 10, storageObjects: 4,
    }, { now: NOW })
    const key = "tenant:ten-a:agent:ag-a1:CA:quota-checkpoint"
    const stub = env.CONVERSATION.getByName(key)
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      const quota = (instance as unknown as { quota: { storage: import("../src/conversation/quota").QuotaStoragePort } }).quota.storage
      const checkpoints = new ConversationCheckpoints({
        conversationID: runtime.id.toString(),
        workspaceID: "default",
        store: new ConversationStore(runtime.storage),
        storage: runtime.storage,
        bucket: env.CHECKPOINTS,
        archiveEnv: { ALLOW_PLAINTEXT_ARCHIVES: "1" },
        quota,
        getControl: async () => ({
          fetch: async () => new Response(new Uint8Array(20), { headers: { "content-length": "20", "x-workspace-fingerprint": "fp" } }),
        }),
        retry: { schedule: async () => {}, cancel: async () => {} },
        count: async () => {},
        deliverError: async () => {},
      })
      const saved = await checkpoints.captureOwned()
      return {
        saved,
        state: await runtime.storage.get<{
          workspaceCheckpointFailure?: Record<string, unknown>
          blocked?: Record<string, unknown>
        }>("state"),
        objects: await env.CHECKPOINTS.list({ prefix: `workspaces/${runtime.id.toString()}/` }),
      }
    })
    expect(result.saved).toBe(false)
    expect(result.objects.objects).toHaveLength(0)
    expect(result.state?.workspaceCheckpointFailure).toMatchObject({ phase: "workspace", reason: "quota" })
    expect(result.state?.blocked).toMatchObject({ code: "quota_exceeded", limit: "storage", metric: "bytes" })
  })

  it("lets an operator inspect any tenant and keeps tenant keys scoped", async () => {
    const operator = await call("/api/limits?tenantID=ten-a&agentID=ag-a1", bearer("test-token"))
    expect(operator.status).toBe(200)
    expect(await operator.json()).toMatchObject({ tenantID: "ten-a", agentID: "ag-a1" })
    const tenantKey = await issueTestTenantKey(env, tenantKeyScope("ten-a"), ["usage:read"])
    const own = await call("/api/limits?agentID=ag-a2", bearer(tenantKey))
    expect(own.status).toBe(200)
    expect(await own.json()).toMatchObject({ tenantID: "ten-a", agentID: "ag-a2" })
    const agentKey = await issueTestTenantKey(env, tenantKeyScope("ten-a", "ag-a1"), ["usage:read"])
    expect((await call("/api/limits?agentID=ag-a2", bearer(agentKey))).status).toBe(403)
    const denied = await call("/api/limits", bearer(await issueTestTenantKey(env, tenantKeyScope("ten-a"), ["conversations:read"])))
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({ code: "insufficient_capability", capability: "usage:read" })
    await d1().prepare("DELETE FROM account_quota_policies").bind().run()
    expect((await call("/api/limits?tenantID=ten-a&agentID=ag-a1", bearer("test-token"))).status).toBe(503)
  })
})

void reserveQuotaStorageWrite
void tenantKeyScope
