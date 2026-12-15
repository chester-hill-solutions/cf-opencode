import { env, runInDurableObject } from "cloudflare:test"
import { beforeAll, beforeEach, describe, expect, it } from "vitest"
// @ts-expect-error SQL text asset applied by the test harness
import quotaMigration from "../migrations/0005_tenancy_quota.sql?raw"
// @ts-expect-error SQL text asset applied by the test harness
import quotaIntegrationMigration from "../migrations/0006_quota_integration.sql?raw"
import { applyMigration } from "./helpers/tenancy-schema"
import { acquireQuotaLease, setAccountQuotaPolicy, setTenantQuotaPolicy } from "../src/tenancy-quota"
import type { QuotaDatabase } from "../src/tenancy-quota-integration"
import { agentSettingsName } from "../src/vault"

const d1 = () => env.TENANCY as unknown as D1Database
const db = () => env.TENANCY as unknown as QuotaDatabase

async function seed() {
  const now = Date.now()
  await d1().prepare("INSERT OR IGNORE INTO tenants (id, slack_team_id, name, created_at) VALUES ('ten-a', 'TEAM-A', 'A', ?1)").bind(now).run()
  await d1().prepare("INSERT OR IGNORE INTO agents (id, tenant_id, name, created_at) VALUES ('ag-a1', 'ten-a', 'A1', ?1)").bind(now).run()
  await setAccountQuotaPolicy(db(), { maxContainers: 10 }, { now })
  await setTenantQuotaPolicy(db(), "ten-a", { maxContainers: 2 }, { now })
}

beforeAll(async () => {
  const target = d1() as unknown as Parameters<typeof applyMigration>[0]
  await applyMigration(target, quotaMigration)
  await applyMigration(target, quotaIntegrationMigration)
})

beforeEach(async () => {
  for (const table of ["container_minute_intervals", "quota_leases", "agent_quota_policies",
    "tenant_quota_policies", "account_quota_policies", "agents", "tenants"]) {
    await d1().prepare(`DELETE FROM ${table}`).bind().run()
  }
  await seed()
})

describe("running lease renewal quota stop", () => {
  it("stops the container through the confirmed-stop path and retains accounting holds", async () => {
    const key = "tenant:ten-a:agent:ag-a1:CA:renew-stop"
    const stub = env.CONVERSATION.getByName(key)
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      const container = {
        running: true, destroys: 0,
        async destroy() { this.running = false; this.destroys++ },
        async setInactivityTimeout() {},
      }
      Object.defineProperty((instance as unknown as { ctx: object }).ctx, "container", { configurable: true, value: container })
      const internal = instance as unknown as {
        leases: { ensureHeld(): Promise<void> }
        processLeaseRenew(payload: { reason: string }): Promise<undefined>
      }
      await internal.leases.ensureHeld()
      const id = runtime.id.toString()
      expect((await acquireQuotaLease(db(), {
        tenantID: "ten-a", agentID: "ag-a1", leaseID: "other-lease",
      })).kind).toBe("granted")
      await setTenantQuotaPolicy(db(), "ten-a", { maxContainers: 1 }, { now: Date.now() })
      const now = Date.now()
      await runtime.storage.put("state", {
        phase: "running", seen: [], pending: {}, turnID: "turn_1", sessionID: "ses_1",
        runStartedAt: now, budgetReservation: { reservationID: "res-1", date: "2027-01-15", dispatched: true },
        turns: [{ id: "turn_1", state: "running", acceptedAt: now, delivery: "queue", digest: "d",
          sessionID: "ses_1", reservationID: "res-1" }],
      })
      await internal.processLeaseRenew({ reason: "lease-renew" })
      return {
        id, container,
        state: await runtime.storage.get<{
          blocked?: Record<string, unknown>
          phase?: string
          settlementError?: string
          closedTurn?: Record<string, unknown>
          budgetReservation?: Record<string, unknown>
          turns?: Array<Record<string, unknown>>
        }>("state"),
        lease: await runtime.storage.get("containerLease"),
      }
    })
    expect(result.container.running).toBe(false)
    expect(result.container.destroys).toBe(1)
    expect(result.lease).toBeUndefined()
    const remaining = await d1().prepare(
      "SELECT lease_id FROM quota_leases WHERE tenant_id = 'ten-a' AND agent_id = 'ag-a1' AND lease_id = ?1",
    ).bind(result.id).first()
    expect(remaining).toBeNull()
    expect(result.state).toMatchObject({
      phase: "idle",
      blocked: { code: "quota_exceeded", limit: "containers", scope: "tenant", state: "stopped" },
      closedTurn: { reason: "quota_stopped" },
      budgetReservation: { reservationID: "res-1", dispatched: true },
    })
    expect(result.state?.settlementError).toMatch(/stopped by quota/)
    expect(result.state?.turns?.[0]).toMatchObject({
      id: "turn_1", state: "failed", blocked: { code: "quota_exceeded", limit: "containers", state: "stopped" },
    })
    const metrics = await env.SETTINGS.getByName(agentSettingsName({ tenantID: "ten-a", agentID: "ag-a1" }))
      .fetch("https://settings/metrics")
    expect(await metrics.json()).toMatchObject({ metrics: { "quota.stopped": 1, "quota.lease.stopped.released": 1 } })
  })

  it("retains the lease and reports a retry when the runtime stop is not confirmed", async () => {
    const key = "tenant:ten-a:agent:ag-a1:CA:renew-stop-fail"
    const stub = env.CONVERSATION.getByName(key)
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      const container = {
        running: true, destroys: 0,
        async destroy() { this.destroys++; throw new Error("still busy") },
        async setInactivityTimeout() {},
      }
      Object.defineProperty((instance as unknown as { ctx: object }).ctx, "container", { configurable: true, value: container })
      const internal = instance as unknown as {
        leases: { ensureHeld(): Promise<void> }
        processLeaseRenew(payload: { reason: string }): Promise<undefined>
      }
      await internal.leases.ensureHeld()
      expect((await acquireQuotaLease(db(), {
        tenantID: "ten-a", agentID: "ag-a1", leaseID: "other-lease-fail",
      })).kind).toBe("granted")
      await setTenantQuotaPolicy(db(), "ten-a", { maxContainers: 1 }, { now: Date.now() })
      await internal.processLeaseRenew({ reason: "lease-renew" })
      return {
        container,
        state: await runtime.storage.get<{
          blocked?: Record<string, unknown>
          phase?: string
          settlementError?: string
          closedTurn?: Record<string, unknown>
          budgetReservation?: Record<string, unknown>
          turns?: Array<Record<string, unknown>>
        }>("state"),
        lease: await runtime.storage.get<{
          desired?: string; status?: string; errorCode?: string
        }>("containerLease"),
      }
    })
    expect(result.container.destroys).toBeGreaterThanOrEqual(1)
    expect(result.lease).toMatchObject({ desired: "held", status: "pending", errorCode: "capacity" })
    expect(result.state?.blocked).toMatchObject({ code: "quota_exceeded", limit: "containers", state: "blocked" })
  })
})
