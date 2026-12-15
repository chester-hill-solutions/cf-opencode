import { env } from "cloudflare:test"
import { beforeAll, beforeEach, describe, expect, it } from "vitest"
// @ts-expect-error SQL text asset applied by the test harness
import quotaMigration from "../migrations/0005_tenancy_quota.sql?raw"
import {
  LEASE_TTL_MS,
  QuotaError,
  acquireQuotaLease,
  activeLeaseInterval,
  evaluateStorageCeiling,
  evaluateUsageCeiling,
  getAccountQuotaPolicy,
  getAgentQuotaPolicy,
  getTenantContainerMinuteUsage,
  getTenantQuotaPolicy,
  quotaLeaseResponse,
  quotaRefusalResponse,
  quotaReleaseResponse,
  quotaRenewResponse,
  quotaUnavailableResponse,
  recordContainerMinuteInterval,
  releaseQuotaLease,
  renewQuotaLease,
  setAccountQuotaPolicy,
  setAgentQuotaPolicy,
  setTenantQuotaPolicy,
  sweepExpiredQuotaLeases,
  utcDayWindow,
  type QuotaDatabase,
  type QuotaLeaseAcquireResult,
  type QuotaRefusal,
} from "../src/tenancy-quota"
import { applyMigration } from "./helpers/tenancy-schema"

const db = () => env.TENANCY as unknown as QuotaDatabase
const d1 = () => env.TENANCY as unknown as D1Database
const NOW = 1_800_000_000_000 // 2027-01-15T08:00:00.000Z, away from UTC midnight
const TTL = LEASE_TTL_MS

function lease(tenantID: string, agentID: string, leaseID: string) {
  return { tenantID, agentID, leaseID }
}

function refusedContainers(
  result: QuotaLeaseAcquireResult | Awaited<ReturnType<typeof renewQuotaLease>>,
): QuotaRefusal {
  if (result.kind !== "refused") throw new Error(`expected refusal, got ${result.kind}`)
  return result.refusal
}

async function cleanup() {
  for (const table of [
    "container_minute_intervals", "quota_leases", "agent_quota_policies",
    "tenant_quota_policies", "account_quota_policies", "channel_bindings", "agents", "tenants",
  ]) {
    await d1().prepare(`DELETE FROM ${table}`).bind().run()
  }
}

async function seed() {
  for (const [tenant, team, name] of [["tq-a", "TQA", "Tenant A"], ["tq-b", "TQB", "Tenant B"]] as const) {
    await d1().prepare(
      "INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4)",
    ).bind(tenant, team, name, NOW).run()
  }
  for (const [agent, tenant, name] of [
    ["tq-a1", "tq-a", "A1"], ["tq-a2", "tq-a", "A2"], ["tq-b1", "tq-b", "B1"],
  ] as const) {
    await d1().prepare(
      "INSERT INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)",
    ).bind(agent, tenant, name, NOW).run()
  }
  await setAccountQuotaPolicy(db(), { maxContainers: 10 }, { now: NOW })
  await setTenantQuotaPolicy(db(), "tq-a", { maxContainers: 4 }, { now: NOW })
  await setTenantQuotaPolicy(db(), "tq-b", { maxContainers: 4 }, { now: NOW })
}

beforeAll(async () => {
  await applyMigration(d1(), quotaMigration)
})

beforeEach(async () => {
  await cleanup()
  await seed()
})

function expectContainersRefusal(
  refusal: QuotaRefusal,
  expected: { scope: "agent" | "tenant" | "account"; used: number; max: number; retryAt: string },
) {
  expect(refusal).toMatchObject({
    ok: false,
    code: "quota_exceeded",
    error: "quota exceeded: containers",
    quota: { limit: "containers", ...expected },
  })
}

describe("0005 tenancy quota migration", () => {
  it("creates policy, lease and metering tables with their indexes and trigger", async () => {
    const tables = await d1().prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('account_quota_policies','tenant_quota_policies','agent_quota_policies','quota_leases','container_minute_intervals')",
    ).all<{ name: string }>()
    expect(tables.results.map(row => row.name).sort()).toEqual([
      "account_quota_policies", "agent_quota_policies", "container_minute_intervals",
      "quota_leases", "tenant_quota_policies",
    ])
    const trigger = await d1().prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'quota_leases_meter_renewal'",
    ).first<{ name: string }>()
    expect(trigger?.name).toBe("quota_leases_meter_renewal")
    const policyColumns = await d1().prepare("PRAGMA table_info(tenant_quota_policies)")
      .all<{ name: string }>()
    expect(policyColumns.results.map(row => row.name)).toEqual(expect.arrayContaining([
      "container_minutes_daily", "storage_bytes", "storage_objects", "usage_usd_daily",
    ]))
  })

  it("rejects invalid policy rows at the database boundary", async () => {
    await expect(d1().prepare(
      "INSERT INTO account_quota_policies (id, max_containers, updated_at) VALUES ('other', 1, 1)",
    ).bind().run()).rejects.toThrow()
    await expect(d1().prepare(
      "UPDATE tenant_quota_policies SET max_containers = 0 WHERE tenant_id = 'tq-a'",
    ).bind().run()).rejects.toThrow()
    await expect(d1().prepare(
      "UPDATE tenant_quota_policies SET container_minutes_daily = -1 WHERE tenant_id = 'tq-a'",
    ).bind().run()).rejects.toThrow()
  })
})

describe("container concurrency scopes", () => {
  it("enforces the agent ceiling without letting an override exceed the tenant cap", async () => {
    await setTenantQuotaPolicy(db(), "tq-a", { maxContainers: 2 }, { now: NOW })
    await setAgentQuotaPolicy(db(), { tenantID: "tq-a", agentID: "tq-a1", maxContainers: 1 }, { now: NOW })
    await setAgentQuotaPolicy(db(), { tenantID: "tq-a", agentID: "tq-a2", maxContainers: 5 }, { now: NOW })

    const first = await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, { now: NOW })
    expect(first).toMatchObject({
      kind: "granted", refreshed: false,
      active: { agent: 1, tenant: 1, account: 1 },
      lease: { leaseID: "l1", expiresAt: NOW + TTL, acquiredAt: NOW },
    })
    const second = await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l2"), ttlMs: TTL }, { now: NOW })
    expectContainersRefusal(refusedContainers(second), {
      scope: "agent", used: 1, max: 1, retryAt: new Date(NOW + TTL).toISOString(),
    })

    const otherAgent = await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a2", "l3"), ttlMs: TTL }, { now: NOW })
    expect(otherAgent).toMatchObject({ kind: "granted", active: { agent: 1, tenant: 2, account: 2 } })
    const tenantFull = await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a2", "l4"), ttlMs: TTL }, { now: NOW })
    expectContainersRefusal(refusedContainers(tenantFull), {
      scope: "tenant", used: 2, max: 2, retryAt: new Date(NOW + TTL).toISOString(),
    })
  })

  it("attributes a tenant-cap refusal to tenant even when one agent holds every slot", async () => {
    await setTenantQuotaPolicy(db(), "tq-a", { maxContainers: 2 }, { now: NOW })
    for (const leaseID of ["l1", "l2"]) {
      expect((await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", leaseID), ttlMs: TTL }, { now: NOW })).kind)
        .toBe("granted")
    }
    const refused = refusedContainers(await acquireQuotaLease(db(), {
      ...lease("tq-a", "tq-a1", "l3"), ttlMs: TTL,
    }, { now: NOW }))
    expectContainersRefusal(refused, {
      scope: "tenant", used: 2, max: 2, retryAt: new Date(NOW + TTL).toISOString(),
    })

    await setAgentQuotaPolicy(db(), { tenantID: "tq-a", agentID: "tq-a1", maxContainers: 5 }, { now: NOW })
    const overridden = refusedContainers(await acquireQuotaLease(db(), {
      ...lease("tq-a", "tq-a1", "l4"), ttlMs: TTL,
    }, { now: NOW }))
    expectContainersRefusal(overridden, {
      scope: "tenant", used: 2, max: 2, retryAt: new Date(NOW + TTL).toISOString(),
    })
  })

  it("enforces the account safety cap across tenants while keeping other tenants independent otherwise", async () => {
    await setAccountQuotaPolicy(db(), { maxContainers: 3 }, { now: NOW })
    for (const leaseID of ["a1", "a2"]) {
      expect((await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", leaseID), ttlMs: TTL }, { now: NOW })).kind)
        .toBe("granted")
    }
    expect((await acquireQuotaLease(db(), { ...lease("tq-b", "tq-b1", "b1"), ttlMs: TTL }, { now: NOW })).kind)
      .toBe("granted")
    const accountFull = await acquireQuotaLease(db(), { ...lease("tq-b", "tq-b1", "b2"), ttlMs: TTL }, { now: NOW })
    expectContainersRefusal(refusedContainers(accountFull), {
      scope: "account", used: 3, max: 3, retryAt: new Date(NOW + TTL).toISOString(),
    })
    const aFull = await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a2", "a3"), ttlMs: TTL }, { now: NOW })
    expectContainersRefusal(refusedContainers(aFull), {
      scope: "account", used: 3, max: 3, retryAt: new Date(NOW + TTL).toISOString(),
    })
    expect((await releaseQuotaLease(db(), lease("tq-a", "tq-a1", "a1"), { now: NOW })).kind).toBe("released")
    expect((await acquireQuotaLease(db(), { ...lease("tq-b", "tq-b1", "b2"), ttlMs: TTL }, { now: NOW })).kind)
      .toBe("granted")
  })

  it("never lets another tenant refresh, acquire or release a held lease", async () => {
    expect((await acquireQuotaLease(db(), { ...lease("tq-b", "tq-b1", "b-held"), ttlMs: TTL }, { now: NOW })).kind)
      .toBe("granted")
    const renew = await renewQuotaLease(db(), { ...lease("tq-a", "tq-a1", "b-held"), ttlMs: TTL }, { now: NOW + 1000 })
    expect(renew.kind).toBe("not_found")
    expect(await releaseQuotaLease(db(), lease("tq-a", "tq-a1", "b-held"), { now: NOW + 1000 }))
      .toEqual({ kind: "released", released: false })
    const steal = await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "b-held"), ttlMs: TTL }, { now: NOW + 1000 })
    expect(steal.kind).toBe("conflict")
    const renewed = await renewQuotaLease(db(), { ...lease("tq-b", "tq-b1", "b-held"), ttlMs: TTL }, { now: NOW + 2000 })
    expect(renewed).toMatchObject({
      kind: "renewed", lease: { leaseID: "b-held", tenantID: "tq-b", agentID: "tq-b1", expiresAt: NOW + 2000 + TTL },
    })
  })

  it("serializes concurrent acquire races against agent, tenant and account caps", async () => {
    await setTenantQuotaPolicy(db(), "tq-a", { maxContainers: 2 }, { now: NOW })
    await setAgentQuotaPolicy(db(), { tenantID: "tq-a", agentID: "tq-a1", maxContainers: 4 }, { now: NOW })
    const tenantRace = await Promise.all(Array.from({ length: 16 }, (_, index) =>
      acquireQuotaLease(db(), {
        ...lease("tq-a", index % 2 === 0 ? "tq-a1" : "tq-a2", `race-a-${index}`), ttlMs: TTL,
      }, { now: NOW })))
    expect(tenantRace.filter(result => result.kind === "granted")).toHaveLength(2)
    expect(tenantRace.filter(result => result.kind === "refused")).toHaveLength(14)
    for (const result of tenantRace.filter(item => item.kind === "refused")) {
      expect(result.kind === "refused" && result.refusal.quota.limit).toBe("containers")
    }
    const activeTenant = await d1().prepare(
      "SELECT COUNT(*) AS count FROM quota_leases WHERE tenant_id = 'tq-a'",
    ).first<{ count: number }>()
    expect(activeTenant?.count).toBe(2)

    await cleanup()
    await seed()
    await setAccountQuotaPolicy(db(), { maxContainers: 2 }, { now: NOW })
    const accountRace = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      acquireQuotaLease(db(), {
        tenantID: index % 2 === 0 ? "tq-a" : "tq-b",
        agentID: index % 2 === 0 ? "tq-a1" : "tq-b1",
        leaseID: `race-account-${index}`,
        ttlMs: TTL,
      }, { now: NOW })))
    expect(accountRace.filter(result => result.kind === "granted")).toHaveLength(2)
    expect(accountRace.filter(result => result.kind === "refused")).toHaveLength(10)
    const activeAccount = await d1().prepare("SELECT COUNT(*) AS count FROM quota_leases")
      .first<{ count: number }>()
    expect(activeAccount?.count).toBe(2)
  })
})

describe("lease lifecycle, expiry and renewal", () => {
  it("releases, ensures idempotent replay and allows reacquisition", async () => {
    await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, { now: NOW })
    expect(await releaseQuotaLease(db(), lease("tq-a", "tq-a1", "l1"), { now: NOW + 120_000 }))
      .toEqual({ kind: "released", released: true })
    expect(await releaseQuotaLease(db(), lease("tq-a", "tq-a1", "l1"), { now: NOW + 120_000 }))
      .toEqual({ kind: "released", released: false })
    const usage = await getTenantContainerMinuteUsage(db(), "tq-a", { now: NOW + 120_000 })
    expect(usage).toMatchObject({ kind: "ok", usage: { usedMinutes: 2, limitMinutes: null } })
    const again = await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, { now: NOW + 120_000 })
    expect(again).toMatchObject({ kind: "granted", refreshed: false, lease: { acquiredAt: NOW + 120_000 } })
    await releaseQuotaLease(db(), lease("tq-a", "tq-a1", "l1"), { now: NOW + 180_000 })
    const total = await getTenantContainerMinuteUsage(db(), "tq-a", { now: NOW + 180_000 })
    expect(total).toMatchObject({ kind: "ok", usage: { usedMinutes: 3 } })
  })

  it("expires a crashed lease after restart, meters its TTL once, and frees capacity only then", async () => {
    await setTenantQuotaPolicy(db(), "tq-a", { maxContainers: 1 }, { now: NOW })
    await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, { now: NOW })
    const stillHeld = await sweepExpiredQuotaLeases(db(), { now: NOW + TTL - 1 })
    expect(stillHeld).toEqual({ kind: "ok", expired: 0 })
    expect((await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l2"), ttlMs: TTL }, {
      now: NOW + TTL - 1,
    })).kind).toBe("refused")
    const swept = await sweepExpiredQuotaLeases(db(), { now: NOW + TTL })
    expect(swept).toEqual({ kind: "ok", expired: 1 })
    const replay = await sweepExpiredQuotaLeases(db(), { now: NOW + TTL })
    expect(replay).toEqual({ kind: "ok", expired: 0 })
    const usage = await getTenantContainerMinuteUsage(db(), "tq-a", { now: NOW + TTL })
    expect(usage).toMatchObject({ kind: "ok", usage: { usedMinutes: 10 } })
    expect((await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l2"), ttlMs: TTL }, {
      now: NOW + TTL,
    })).kind).toBe("granted")
  })

  it("never frees a renewed slot on old-expiry sweep and accounts renewals only once", async () => {
    await setTenantQuotaPolicy(db(), "tq-a", { maxContainers: 1 }, { now: NOW })
    await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, { now: NOW })
    const renewed = await renewQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, {
      now: NOW + 300_000,
    })
    expect(renewed).toMatchObject({
      kind: "renewed",
      lease: { acquiredAt: NOW, renewedAt: NOW + 300_000, expiresAt: NOW + 300_000 + TTL, meteredUntil: NOW + 300_000 },
    })
    const replay = await renewQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, {
      now: NOW + 300_000,
    })
    expect(replay.kind).toBe("renewed")
    const afterOldExpiry = await sweepExpiredQuotaLeases(db(), { now: NOW + TTL })
    expect(afterOldExpiry).toEqual({ kind: "ok", expired: 0 })
    const usage = await getTenantContainerMinuteUsage(db(), "tq-a", { now: NOW + 300_000 })
    expect(usage).toMatchObject({ kind: "ok", usage: { usedMinutes: 5 } })
    expect((await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l2"), ttlMs: TTL }, {
      now: NOW + TTL,
    })).kind).toBe("refused")
    expect((await renewQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, {
      now: NOW + 300_000 + TTL,
    })).kind).toBe("not_found")
    expect(await sweepExpiredQuotaLeases(db(), { now: NOW + 300_000 + TTL }))
      .toEqual({ kind: "ok", expired: 1 })
    const finalUsage = await getTenantContainerMinuteUsage(db(), "tq-a", { now: NOW + 300_000 + TTL })
    expect(finalUsage).toMatchObject({ kind: "ok", usage: { usedMinutes: 15 } })
  })

  it("sweeps an expired row without freeing a newly active lease", async () => {
    await setTenantQuotaPolicy(db(), "tq-a", { maxContainers: 1 }, { now: NOW })
    await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "old"), ttlMs: 60_000 }, { now: NOW })
    expect((await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "new"), ttlMs: 60_000 }, {
      now: NOW + 60_000,
    })).kind).toBe("granted")
    expect(await sweepExpiredQuotaLeases(db(), { now: NOW + 60_000 }))
      .toEqual({ kind: "ok", expired: 1 })
    const rows = await d1().prepare("SELECT lease_id FROM quota_leases").all<{ lease_id: string }>()
    expect(rows.results.map(row => row.lease_id)).toEqual(["new"])
    expect((await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "third"), ttlMs: 60_000 }, {
      now: NOW + 60_000,
    })).kind).toBe("refused")
  })

  it("refuses renewal when a lowered ceiling removes headroom for an active lease", async () => {
    await setTenantQuotaPolicy(db(), "tq-a", { maxContainers: 2 }, { now: NOW })
    await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, { now: NOW })
    await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l2"), ttlMs: TTL }, { now: NOW })
    await setTenantQuotaPolicy(db(), "tq-a", { maxContainers: 1 }, { now: NOW + 1000 })
    const refusal = refusedContainers(await renewQuotaLease(db(), {
      ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL,
    }, { now: NOW + 1000 }))
    expectContainersRefusal(refusal, {
      scope: "tenant", used: 2, max: 1, retryAt: new Date(NOW + TTL).toISOString(),
    })
    await releaseQuotaLease(db(), lease("tq-a", "tq-a1", "l2"), { now: NOW + 2000 })
    expect((await renewQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, {
      now: NOW + 2000,
    })).kind).toBe("renewed")
  })
})

describe("container-minute metering and ceilings", () => {
  it("records bounded, replay-safe intervals from renewals and releases", async () => {
    await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, { now: NOW })
    await renewQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, { now: NOW + 180_000 })
    await renewQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, { now: NOW + 180_000 })
    await releaseQuotaLease(db(), lease("tq-a", "tq-a1", "l1"), { now: NOW + 240_000 })
    await releaseQuotaLease(db(), lease("tq-a", "tq-a1", "l1"), { now: NOW + 240_000 })
    const rows = await d1().prepare(
      "SELECT started_at, ended_at, duration_ms FROM container_minute_intervals ORDER BY started_at",
    ).all<{ started_at: number; ended_at: number; duration_ms: number }>()
    expect(rows.results).toEqual([
      { started_at: NOW, ended_at: NOW + 180_000, duration_ms: 180_000 },
      { started_at: NOW + 180_000, ended_at: NOW + 240_000, duration_ms: 60_000 },
    ])
    const usage = await getTenantContainerMinuteUsage(db(), "tq-a", { now: NOW + 240_000 })
    expect(usage).toMatchObject({ kind: "ok", usage: { usedMs: 240_000, usedMinutes: 4 } })
  })

  it("replays explicit metering intervals idempotently and splits across the UTC day window", async () => {
    const window = utcDayWindow(NOW)
    const first = await recordContainerMinuteInterval(db(), {
      ...lease("tq-a", "tq-a1", "receipt-l1"), startedAt: window.startMs, endedAt: window.startMs + 120_000,
      recordedAt: NOW,
    })
    expect(first).toMatchObject({ kind: "recorded", recorded: true })
    const replay = await recordContainerMinuteInterval(db(), {
      ...lease("tq-a", "tq-a1", "receipt-l1"), startedAt: window.startMs, endedAt: window.startMs + 120_000,
      recordedAt: NOW,
    })
    expect(replay).toEqual(first.kind === "recorded" ? { ...first, recorded: false } : first)
    const nextDay = await getTenantContainerMinuteUsage(db(), "tq-a", { now: window.endMs + 1000 })
    expect(nextDay).toMatchObject({ kind: "ok", usage: { usedMs: 0, usedMinutes: 0 } })
    const today = await getTenantContainerMinuteUsage(db(), "tq-a", { now: NOW })
    expect(today).toMatchObject({ kind: "ok", usage: { usedMs: 120_000, usedMinutes: 2 } })
    expect(await recordContainerMinuteInterval(db(), {
      ...lease("tq-a", "tq-a1", "bad"), startedAt: 10, endedAt: 10, recordedAt: NOW,
    })).toMatchObject({ kind: "invalid" })
  })

  it("refuses acquire and renewal when daily container-minute headroom is exhausted", async () => {
    await setTenantQuotaPolicy(db(), "tq-a", { maxContainers: 4, containerMinutesDaily: 5 }, { now: NOW })
    await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, { now: NOW })
    await renewQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, { now: NOW + 180_000 })
    await releaseQuotaLease(db(), lease("tq-a", "tq-a1", "l1"), { now: NOW + 240_000 })
    await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l2"), ttlMs: TTL }, { now: NOW + 240_000 })
    const renewal = await renewQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l2"), ttlMs: TTL }, {
      now: NOW + 300_000,
    })
    const refusal = refusedContainers(renewal)
    expect(refusal).toEqual(expect.objectContaining({
      code: "quota_exceeded", error: "quota exceeded: container_minutes",
      quota: {
        limit: "container_minutes", scope: "tenant", used: 5, max: 5,
        retryAt: new Date(utcDayWindow(NOW).endMs).toISOString(),
      },
    }))
    await releaseQuotaLease(db(), lease("tq-a", "tq-a1", "l2"), { now: NOW + 300_000 })
    const usage = await getTenantContainerMinuteUsage(db(), "tq-a", { now: NOW + 300_000 })
    expect(usage).toMatchObject({ kind: "ok", usage: { usedMinutes: 5, limitMinutes: 5 } })
    const blocked = await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l3"), ttlMs: TTL }, {
      now: NOW + 300_000,
    })
    expect(blocked.kind === "refused" && blocked.refusal.quota.limit).toBe("container_minutes")
    const nextDay = await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l3"), ttlMs: TTL }, {
      now: utcDayWindow(NOW).endMs + 1000,
    })
    expect(nextDay.kind).toBe("granted")
  })

  it("computes bounded active lease intervals without exceeding the previous TTL", () => {
    expect(activeLeaseInterval({ meteredUntil: NOW, expiresAt: NOW + TTL }, NOW + 300_000))
      .toEqual({ startedAt: NOW, endedAt: NOW + 300_000, durationMs: 300_000 })
    expect(activeLeaseInterval({ meteredUntil: NOW, expiresAt: NOW + TTL }, NOW + TTL + 300_000))
      .toEqual({ startedAt: NOW, endedAt: NOW + TTL, durationMs: TTL })
    expect(activeLeaseInterval({ meteredUntil: NOW + TTL, expiresAt: NOW + TTL }, NOW + TTL)).toBeUndefined()
  })
})

describe("storage and usage ceiling hooks", () => {
  it("allows writes within storage ceilings and refuses projected byte/object overruns", () => {
    expect(evaluateStorageCeiling({
      limitBytes: 1000, limitObjects: 10, usedBytes: 900, usedObjects: 9, addBytes: 100, addObjects: 1,
    })).toEqual({ kind: "allowed", usedBytes: 1000, usedObjects: 10 })
    const bytes = evaluateStorageCeiling({
      limitBytes: 1000, limitObjects: 10, usedBytes: 900, usedObjects: 2, addBytes: 101, addObjects: 1,
    })
    expect(bytes).toMatchObject({
      kind: "refused",
      refusal: {
        code: "quota_exceeded", error: "quota exceeded: storage",
        quota: { limit: "storage", scope: "tenant", used: 1001, max: 1000, metric: "bytes" },
      },
    })
    const objects = evaluateStorageCeiling({
      limitBytes: null, limitObjects: 2, usedBytes: 0, usedObjects: 2, addBytes: 1, addObjects: 1,
    })
    expect(objects).toMatchObject({
      kind: "refused",
      refusal: { quota: { limit: "storage", scope: "tenant", used: 3, max: 2, metric: "objects" } },
    })
  })

  it("admits known usage under the ceiling and refuses known overruns with the UTC reset", () => {
    expect(evaluateUsageCeiling({
      limitUSD: 5, actualUSD: 1, reservedUSD: 1, requestedUSD: 2, now: NOW,
    })).toEqual({ kind: "allowed", usedUSD: 4, limitUSD: 5 })
    const refused = evaluateUsageCeiling({
      limitUSD: 5, actualUSD: 3, reservedUSD: 1, requestedUSD: 1.5, now: NOW,
    })
    expect(refused).toMatchObject({
      kind: "refused",
      refusal: {
        ok: false, error: "quota exceeded: usage_usd", code: "quota_exceeded",
        quota: {
          limit: "usage_usd", scope: "tenant", used: 5.5, max: 5,
          retryAt: new Date(utcDayWindow(NOW).endMs).toISOString(),
        },
      },
    })
    expect(evaluateUsageCeiling({
      limitUSD: null, actualUSD: 1, reservedUSD: 1, requestedUSD: 2,
    })).toMatchObject({ kind: "allowed", usedUSD: 4, limitUSD: null })
  })

  it("never treats an unknown usage cost as zero or free headroom", () => {
    const unknownRequest = evaluateUsageCeiling({
      limitUSD: 5, actualUSD: 1, reservedUSD: 2, requestedUSD: null, now: NOW,
    })
    expect(unknownRequest).toEqual({
      kind: "unknown", limit: "usage_usd", scope: "tenant",
      knownUSD: 3, limitUSD: 5, unknownSourceIDs: ["requested"],
    })
    expect("usedUSD" in unknownRequest).toBe(false)
    const knownUnknown = evaluateUsageCeiling({
      limitUSD: 5, actualUSD: 0.5, reservedUSD: 0, requestedUSD: 1,
      unknownSourceIDs: ["provider-call-1"], now: NOW,
    })
    expect(knownUnknown).toEqual({
      kind: "unknown", limit: "usage_usd", scope: "tenant",
      knownUSD: 0.5, limitUSD: 5, unknownSourceIDs: ["provider-call-1"],
    })
  })
})

describe("typed refusal and fail-closed unavailable results", () => {
  it("keeps policy validation typed and checks live tenant/agent ownership", async () => {
    expect(await getAccountQuotaPolicy(db())).toMatchObject({ maxContainers: 10 })
    expect(await getTenantQuotaPolicy(db(), "tq-a")).toMatchObject({ tenantID: "tq-a", maxContainers: 4 })
    expect(await getAgentQuotaPolicy(db(), "tq-a", "tq-a1")).toBeNull()
    await expect(setTenantQuotaPolicy(db(), "tq-a", { maxContainers: 0 }, { now: NOW }))
      .rejects.toMatchObject({ code: "invalid_policy" })
    await expect(setTenantQuotaPolicy(db(), "tq-a", {
      maxContainers: 1, usageUSDaily: -1,
    }, { now: NOW })).rejects.toBeInstanceOf(QuotaError)
    await expect(setTenantQuotaPolicy(db(), "missing", { maxContainers: 1 }, { now: NOW }))
      .rejects.toMatchObject({ code: "tenant_not_found" })
    await expect(setAgentQuotaPolicy(db(), { tenantID: "tq-a", agentID: "tq-b1", maxContainers: 1 }, { now: NOW }))
      .rejects.toMatchObject({ code: "agent_not_found" })
  })

  it("maps quota refusals to 429 with the stable contract and Retry-After", async () => {
    await setTenantQuotaPolicy(db(), "tq-a", { maxContainers: 1 }, { now: NOW })
    await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, { now: NOW })
    const result = await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l2"), ttlMs: TTL }, { now: NOW })
    const response = quotaLeaseResponse(result, { now: NOW })
    expect(response.status).toBe(429)
    expect(response.headers.get("Retry-After")).toBe(String(TTL / 1000))
    const body = await response.json() as QuotaRefusal
    expect(body).toMatchObject({
      ok: false,
      error: "quota exceeded: containers",
      code: "quota_exceeded",
      quota: {
        limit: "containers", scope: "tenant", used: 1, max: 1,
        retryAt: new Date(NOW + TTL).toISOString(),
      },
    })
    expect(quotaRefusalResponse(body, { now: NOW }).status).toBe(429)
    const storage = evaluateStorageCeiling({
      limitBytes: 1, limitObjects: null, usedBytes: 1, usedObjects: 0, addBytes: 1, addObjects: 0,
    })
    if (storage.kind !== "refused") throw new Error("expected storage refusal")
    expect(quotaRefusalResponse(storage.refusal, { now: NOW }).headers.get("Retry-After")).toBeNull()
  })

  it("fails closed with unavailable when the database or policy state is missing", async () => {
    await d1().prepare("DELETE FROM account_quota_policies").bind().run()
    const noAccount = await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, { now: NOW })
    expect(noAccount.kind).toBe("unavailable")
    expect((await quotaLeaseResponse(noAccount)).status).toBe(503)
    await d1().prepare("DELETE FROM tenant_quota_policies WHERE tenant_id = 'tq-a'").bind().run()
    await setAccountQuotaPolicy(db(), { maxContainers: 10 }, { now: NOW })
    const noTenant = await acquireQuotaLease(db(), { ...lease("tq-a", "tq-a1", "l1"), ttlMs: TTL }, { now: NOW })
    expect(noTenant.kind).toBe("unavailable")
    const unknownAgent = await acquireQuotaLease(db(), {
      ...lease("tq-a", "missing", "l1"), ttlMs: TTL,
    }, { now: NOW })
    expect(unknownAgent.kind).toBe("unavailable")
    const unavailable = quotaUnavailableResponse()
    expect(unavailable.status).toBe(503)
    expect(await unavailable.json()).toMatchObject({ ok: false, code: "quota_unavailable" })
  })

  it("turns database failures into unavailable for every authority mutation", async () => {
    const broken = {
      prepare(): never { throw new Error("d1 unavailable") },
      batch(): Promise<readonly unknown[]> { return Promise.reject(new Error("d1 unavailable")) },
    } as unknown as QuotaDatabase
    const identity = lease("tq-a", "tq-a1", "l1")
    expect(await acquireQuotaLease(broken, { ...identity, ttlMs: TTL }, { now: NOW }))
      .toMatchObject({ kind: "unavailable", reason: "d1 unavailable" })
    expect(await renewQuotaLease(broken, { ...identity, ttlMs: TTL }, { now: NOW }))
      .toMatchObject({ kind: "unavailable", reason: "d1 unavailable" })
    expect(await releaseQuotaLease(broken, identity, { now: NOW }))
      .toMatchObject({ kind: "unavailable", reason: "d1 unavailable" })
    expect(await sweepExpiredQuotaLeases(broken, { now: NOW }))
      .toMatchObject({ kind: "unavailable", reason: "d1 unavailable" })
    expect(await recordContainerMinuteInterval(broken, {
      ...identity, startedAt: NOW, endedAt: NOW + 60_000, recordedAt: NOW,
    })).toMatchObject({ kind: "unavailable", reason: "d1 unavailable" })
    expect(await getTenantContainerMinuteUsage(broken, "tq-a", { now: NOW }))
      .toMatchObject({ kind: "unavailable", reason: "d1 unavailable" })
    expect(quotaRenewResponse(await renewQuotaLease(broken, { ...identity, ttlMs: TTL }, { now: NOW })).status)
      .toBe(503)
    expect(quotaReleaseResponse(await releaseQuotaLease(broken, identity, { now: NOW })).status).toBe(503)
    expect(quotaLeaseResponse(await acquireQuotaLease(broken, { ...identity, ttlMs: TTL }, { now: NOW })).status)
      .toBe(503)
  })
})
