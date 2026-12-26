import { beforeEach, describe, expect, it } from "vitest"
import {
  LEASE_TTL_MS, acquireQuotaLease, evaluateStorageCeiling, evaluateUsageCeiling,
  getTenantContainerMinuteUsage, quotaLeaseResponse, quotaRefusalResponse, quotaReleaseResponse,
  quotaRenewResponse, quotaUnavailableResponse, recordContainerMinuteInterval, releaseQuotaLease,
  renewQuotaLease, setAccountQuotaPolicy, setAgentQuotaPolicy, setTenantQuotaPolicy,
  utcDayWindow, type QuotaDatabase, type QuotaRefusal,
} from "../src/tenancy-quota"
import {
  A1, A2, B1, B2, TENANT_A, TENANT_B, faultyTenancy, matrixDb, prepareIsolationMatrix,
} from "./helpers/isolation-matrix"

const NOW = 1_800_000_000_000 // 2027-01-15T08:00:00.000Z, away from UTC midnight
const TTL = LEASE_TTL_MS
const db = () => matrixDb() as unknown as QuotaDatabase

function lease(agent: { tenantID: string; agentID: string }, leaseID: string) {
  return { tenantID: agent.tenantID, agentID: agent.agentID, leaseID }
}

function refused(
  result: Awaited<ReturnType<typeof acquireQuotaLease>> | Awaited<ReturnType<typeof renewQuotaLease>>,
): QuotaRefusal {
  if (result.kind !== "refused") throw new Error(`expected refusal, got ${result.kind}`)
  return result.refusal
}

async function seedPolicies(options: { account?: number; a?: number; b?: number; minutesA?: number | null; minutesB?: number | null } = {}) {
  await setAccountQuotaPolicy(db(), { maxContainers: options.account ?? 10 }, { now: NOW })
  await setTenantQuotaPolicy(db(), TENANT_A, {
    maxContainers: options.a ?? 4, containerMinutesDaily: options.minutesA ?? null,
  }, { now: NOW })
  await setTenantQuotaPolicy(db(), TENANT_B, {
    maxContainers: options.b ?? 4, containerMinutesDaily: options.minutesB ?? null,
  }, { now: NOW })
}

beforeEach(async () => {
  await prepareIsolationMatrix()
})

describe("R1-9 concurrency, quota and lease isolation", () => {
  it("enforces agent and tenant caps across concurrent A/B acquisitions without letting A exhaust B", async () => {
    await seedPolicies({ account: 10, a: 2, b: 2 })
    await setAgentQuotaPolicy(db(), { tenantID: TENANT_A, agentID: A1.agentID, maxContainers: 1 }, { now: NOW })
    const attempts = [
      lease(A1, "a1-1"), lease(A1, "a1-2"), lease(A2, "a2-1"), lease(A2, "a2-2"),
      lease(B1, "b1-1"), lease(B1, "b1-2"), lease(B2, "b2-1"), lease(B2, "b2-2"),
    ]
    const results = await Promise.all(attempts.map(item =>
      acquireQuotaLease(db(), { ...item, ttlMs: TTL }, { now: NOW })))
    const granted = results.filter(result => result.kind === "granted")
    expect(granted).toHaveLength(4)
    expect(granted.filter(result => result.kind === "granted" && result.lease.tenantID === TENANT_A)).toHaveLength(2)
    expect(granted.filter(result => result.kind === "granted" && result.lease.tenantID === TENANT_B)).toHaveLength(2)
    for (const result of results.filter(item => item.kind === "refused")) {
      if (result.kind !== "refused") continue
      expect(result.refusal).toMatchObject({ code: "quota_exceeded", quota: { limit: "containers" } })
    }
    const aCapped = refused(await acquireQuotaLease(db(), { ...lease(A2, "a2-3"), ttlMs: TTL }, { now: NOW }))
    expect(aCapped).toMatchObject({
      code: "quota_exceeded", error: "quota exceeded: containers",
      quota: { limit: "containers", scope: "tenant", used: 2, max: 2 },
    })
    const responseA = quotaLeaseResponse({ kind: "refused", refusal: aCapped }, { now: NOW })
    expect(responseA.status).toBe(429)
    expect(responseA.headers.get("Retry-After")).toBe(String(TTL / 1000))

    const bCapped = refused(await acquireQuotaLease(db(), { ...lease(B2, "b2-3"), ttlMs: TTL }, { now: NOW }))
    expect(bCapped).toMatchObject({ quota: { limit: "containers", scope: "tenant", used: 2, max: 2 } })

    // Releasing A's own lease only frees A capacity, never B's occupied tenant slots.
    const aLease = granted.find(result => result.kind === "granted" && result.lease.tenantID === TENANT_A)
    if (!aLease || aLease.kind !== "granted") throw new Error("missing A lease")
    const aLeaseAgent = aLease.lease.agentID === A1.agentID ? A1 : A2
    expect(await releaseQuotaLease(db(), lease(aLeaseAgent, aLease.lease.leaseID), { now: NOW + 1000 }))
      .toEqual({ kind: "released", released: true })
    expect((await acquireQuotaLease(db(), { ...lease(A2, "a2-4"), ttlMs: TTL }, { now: NOW + 1000 })).kind).toBe("granted")
    expect((await acquireQuotaLease(db(), { ...lease(B2, "b2-4"), ttlMs: TTL }, { now: NOW + 1000 })).kind).toBe("refused")

    // An agent ceiling override can never exceed the tenant ceiling.
    await setAgentQuotaPolicy(db(), { tenantID: TENANT_A, agentID: A2.agentID, maxContainers: 9 }, { now: NOW })
    const cappedByTenant = refused(await acquireQuotaLease(db(), {
      ...lease(A2, "a2-5"), ttlMs: TTL,
    }, { now: NOW + 2000 }))
    expect(cappedByTenant.quota).toMatchObject({ limit: "containers", used: 2, max: 2 })
    expect(["agent", "tenant"]).toContain(cappedByTenant.quota.scope)
  })

  it("enforces the account safety cap across both tenants and frees slots only for the actual release", async () => {
    await seedPolicies({ account: 3, a: 4, b: 4 })
    const attempts = Array.from({ length: 8 }, (_, index) => index % 2 === 0
      ? lease(A1, `acct-a-${index}`)
      : lease(B1, `acct-b-${index}`))
    const results = await Promise.all(attempts.map(item =>
      acquireQuotaLease(db(), { ...item, ttlMs: TTL }, { now: NOW })))
    expect(results.filter(result => result.kind === "granted")).toHaveLength(3)
    for (const result of results.filter(item => item.kind === "refused")) {
      if (result.kind !== "refused") continue
      expect(result.refusal.quota).toMatchObject({ limit: "containers", scope: "account", used: 3, max: 3 })
    }
    const held = results.filter((result): result is Extract<typeof result, { kind: "granted" }> => result.kind === "granted")
    expect(held).toHaveLength(3)
    const owner = held[0]
    if (!owner) throw new Error("missing held lease")
    const heldAgent = owner.lease.agentID === A1.agentID ? A1 : B1
    expect((await releaseQuotaLease(db(), lease(heldAgent, owner.lease.leaseID), { now: NOW + 1000 })).kind).toBe("released")
    const next = await acquireQuotaLease(db(), { ...lease(B2, "acct-next"), ttlMs: TTL }, { now: NOW + 1000 })
    expect(next.kind).toBe("granted")
  })

  it("isolates container-minute usage and USD/storage ceilings between tenants", async () => {
    await seedPolicies({ account: 10, a: 4, b: 4, minutesA: 3, minutesB: 10 })
    expect((await acquireQuotaLease(db(), { ...lease(A1, "min-a1"), ttlMs: TTL }, { now: NOW })).kind).toBe("granted")
    expect((await renewQuotaLease(db(), { ...lease(A1, "min-a1"), ttlMs: TTL }, { now: NOW + 120_000 })).kind).toBe("renewed")
    expect((await releaseQuotaLease(db(), lease(A1, "min-a1"), { now: NOW + 180_000 })).kind).toBe("released")

    const blocked = refused(await acquireQuotaLease(db(), { ...lease(A1, "min-a2"), ttlMs: TTL }, { now: NOW + 180_000 }))
    expect(blocked).toEqual(expect.objectContaining({
      code: "quota_exceeded", error: "quota exceeded: container_minutes",
      quota: {
        limit: "container_minutes", scope: "tenant", used: 3, max: 3,
        retryAt: new Date(utcDayWindow(NOW).endMs).toISOString(),
      },
    }))
    expect(quotaRefusalResponse(blocked, { now: NOW + 180_000 }).status).toBe(429)

    // B's budget and metering are untouched by A's exhaustion.
    expect((await acquireQuotaLease(db(), { ...lease(B1, "min-b1"), ttlMs: TTL }, { now: NOW + 180_000 })).kind).toBe("granted")
    expect((await renewQuotaLease(db(), { ...lease(B1, "min-b1"), ttlMs: TTL }, { now: NOW + 240_000 })).kind).toBe("renewed")
    expect((await releaseQuotaLease(db(), lease(B1, "min-b1"), { now: NOW + 300_000 })).kind).toBe("released")
    expect(await getTenantContainerMinuteUsage(db(), TENANT_A, { now: NOW + 300_000 })).toMatchObject({
      kind: "ok", usage: { usedMinutes: 3, limitMinutes: 3 },
    })
    expect(await getTenantContainerMinuteUsage(db(), TENANT_B, { now: NOW + 300_000 })).toMatchObject({
      kind: "ok", usage: { usedMinutes: 2, limitMinutes: 10 },
    })

    // Explicit receipts are attributed only to the tenant/agent that recorded them.
    expect(await recordContainerMinuteInterval(db(), {
      ...lease(B2, "receipt-b2"), startedAt: NOW, endedAt: NOW + 60_000, recordedAt: NOW,
    })).toMatchObject({ kind: "recorded", recorded: true })
    expect(await getTenantContainerMinuteUsage(db(), TENANT_A, { now: NOW + 60_000 })).toMatchObject({
      kind: "ok", usage: { usedMinutes: 3 },
    })
    expect(await getTenantContainerMinuteUsage(db(), TENANT_B, { now: NOW + 60_000 })).toMatchObject({
      kind: "ok", usage: { usedMinutes: 3 },
    })

    const refusedA = evaluateUsageCeiling({
      limitUSD: 5, actualUSD: 4, reservedUSD: 1, requestedUSD: 1, now: NOW,
    })
    expect(refusedA).toMatchObject({
      kind: "refused", refusal: { quota: { limit: "usage_usd", scope: "tenant", used: 6, max: 5 } },
    })
    expect(evaluateUsageCeiling({
      limitUSD: 5, actualUSD: 1, reservedUSD: 0.5, requestedUSD: 1, now: NOW,
    })).toMatchObject({ kind: "allowed", usedUSD: 2.5 })
    expect(evaluateUsageCeiling({
      limitUSD: 5, actualUSD: 0.5, reservedUSD: 0, requestedUSD: null, now: NOW,
    })).toMatchObject({ kind: "unknown", unknownSourceIDs: ["requested"] })

    expect(evaluateStorageCeiling({
      limitBytes: 100, limitObjects: null, usedBytes: 90, usedObjects: 0, addBytes: 20, addObjects: 0,
    })).toMatchObject({
      kind: "refused", refusal: { quota: { limit: "storage", scope: "tenant", used: 110, max: 100, metric: "bytes" } },
    })
    expect(evaluateStorageCeiling({
      limitBytes: 1000, limitObjects: 10, usedBytes: 90, usedObjects: 1, addBytes: 20, addObjects: 1,
    })).toEqual({ kind: "allowed", usedBytes: 110, usedObjects: 2 })
  })

  it("never lets another tenant or sibling agent renew, release or steal a held lease", async () => {
    await seedPolicies({ account: 10, a: 4, b: 4 })
    expect((await acquireQuotaLease(db(), { ...lease(B1, "b-held"), ttlMs: TTL }, { now: NOW })).kind).toBe("granted")
    expect((await acquireQuotaLease(db(), { ...lease(B2, "b-sibling"), ttlMs: TTL }, { now: NOW })).kind).toBe("granted")

    expect(await renewQuotaLease(db(), { ...lease(A1, "b-held"), ttlMs: TTL }, { now: NOW + 1000 })).toEqual({ kind: "not_found" })
    expect(await renewQuotaLease(db(), { ...lease(A1, "b-sibling"), ttlMs: TTL }, { now: NOW + 1000 })).toEqual({ kind: "not_found" })
    expect(await releaseQuotaLease(db(), lease(A1, "b-held"), { now: NOW + 1000 })).toEqual({ kind: "released", released: false })
    expect(await releaseQuotaLease(db(), lease(A2, "b-sibling"), { now: NOW + 1000 })).toEqual({ kind: "released", released: false })
    expect(await acquireQuotaLease(db(), { ...lease(A1, "b-held"), ttlMs: TTL }, { now: NOW + 1000 })).toEqual({ kind: "conflict" })
    expect(quotaLeaseResponse({ kind: "conflict" }).status).toBe(409)

    expect((await renewQuotaLease(db(), { ...lease(B1, "b-held"), ttlMs: TTL }, { now: NOW + 2000 })).kind).toBe("renewed")
    expect((await releaseQuotaLease(db(), lease(B1, "b-held"), { now: NOW + 3000 })).kind).toBe("released")

    // Sibling agents in one tenant are isolated too.
    expect((await acquireQuotaLease(db(), { ...lease(A2, "a-sibling"), ttlMs: TTL }, { now: NOW })).kind).toBe("granted")
    expect(await renewQuotaLease(db(), { ...lease(A1, "a-sibling"), ttlMs: TTL }, { now: NOW + 1000 })).toEqual({ kind: "not_found" })
    expect(await releaseQuotaLease(db(), lease(A1, "a-sibling"), { now: NOW + 1000 })).toEqual({ kind: "released", released: false })
    expect((await renewQuotaLease(db(), { ...lease(A2, "a-sibling"), ttlMs: TTL }, { now: NOW + 1000 })).kind).toBe("renewed")
  })

  it("refuses renewal for a downgraded tenant while the other tenant and existing settlement stay intact", async () => {
    await seedPolicies({ account: 10, a: 2, b: 2 })
    expect((await acquireQuotaLease(db(), { ...lease(A1, "down-a1"), ttlMs: TTL }, { now: NOW })).kind).toBe("granted")
    expect((await acquireQuotaLease(db(), { ...lease(A2, "down-a2"), ttlMs: TTL }, { now: NOW })).kind).toBe("granted")
    expect((await acquireQuotaLease(db(), { ...lease(B1, "down-b1"), ttlMs: TTL }, { now: NOW })).kind).toBe("granted")

    await setTenantQuotaPolicy(db(), TENANT_A, { maxContainers: 1 }, { now: NOW + 1000 })
    const refusedA = refused(await renewQuotaLease(db(), { ...lease(A1, "down-a1"), ttlMs: TTL }, { now: NOW + 1000 }))
    expect(refusedA).toMatchObject({ code: "quota_exceeded", quota: { limit: "containers", max: 1 } })
    expect((await renewQuotaLease(db(), { ...lease(B1, "down-b1"), ttlMs: TTL }, { now: NOW + 1000 })).kind).toBe("renewed")

    // Releasing the sibling frees the tenant/agent ceiling; the refused lease remains accounted and releasable.
    expect((await releaseQuotaLease(db(), lease(A2, "down-a2"), { now: NOW + 2000 })).kind).toBe("released")
    const usage = await getTenantContainerMinuteUsage(db(), TENANT_A, { now: NOW + 2000 })
    expect(usage.kind).toBe("ok")
    expect((await releaseQuotaLease(db(), lease(A1, "down-a1"), { now: NOW + 2000 })).kind).toBe("released")

    // Downgrading a running tenant's minute ceiling refuses renewal, while B still renews.
    await seedPolicies({ account: 10, a: 4, b: 4 })
    expect((await acquireQuotaLease(db(), { ...lease(A1, "min-down-a"), ttlMs: TTL }, { now: NOW })).kind).toBe("granted")
    await setTenantQuotaPolicy(db(), TENANT_A, { maxContainers: 4, containerMinutesDaily: 1 }, { now: NOW + 1000 })
    const minutesRefused = refused(await renewQuotaLease(db(), { ...lease(A1, "min-down-a"), ttlMs: TTL }, { now: NOW + 120_000 }))
    expect(minutesRefused.quota.limit).toBe("container_minutes")
    expect(quotaRenewResponse({ kind: "refused", refusal: minutesRefused }, { now: NOW + 120_000 }).status).toBe(429)
    expect((await renewQuotaLease(db(), { ...lease(B1, "down-b1"), ttlMs: TTL }, { now: NOW + 120_000 })).kind).toBe("renewed")
    expect((await releaseQuotaLease(db(), lease(A1, "min-down-a"), { now: NOW + 180_000 })).kind).toBe("released")
  })

  it("fails closed with 503 unavailable and grants no lease when D1, policy state or authority fails", async () => {
    expect(await acquireQuotaLease(db(), { ...lease(A1, "no-policy"), ttlMs: TTL }, { now: NOW })).toMatchObject({
      kind: "unavailable",
    })
    expect(quotaLeaseResponse({ kind: "unavailable", reason: "D1 timeout" }).status).toBe(503)
    expect(quotaUnavailableResponse().status).toBe(503)
    expect(await quotaUnavailableResponse().json()).toMatchObject({ ok: false, code: "quota_unavailable" })

    await setAccountQuotaPolicy(db(), { maxContainers: 4 }, { now: NOW })
    expect((await acquireQuotaLease(db(), { ...lease(A1, "no-tenant"), ttlMs: TTL }, { now: NOW })).kind).toBe("unavailable")
    await setTenantQuotaPolicy(db(), TENANT_A, { maxContainers: 4 }, { now: NOW })
    await matrixDb().prepare("DELETE FROM account_quota_policies").bind().run()
    expect((await acquireQuotaLease(db(), { ...lease(A1, "no-account"), ttlMs: TTL }, { now: NOW })).kind).toBe("unavailable")

    const broken: QuotaDatabase = {
      prepare() { throw new Error("D1 timeout") },
      async batch() { throw new Error("D1 timeout") },
    }
    const identity = lease(A1, "broken")
    expect(await acquireQuotaLease(broken, { ...identity, ttlMs: TTL }, { now: NOW })).toMatchObject({ kind: "unavailable" })
    expect(await renewQuotaLease(broken, { ...identity, ttlMs: TTL }, { now: NOW })).toMatchObject({ kind: "unavailable" })
    expect(await releaseQuotaLease(broken, identity, { now: NOW })).toMatchObject({ kind: "unavailable" })
    expect(await recordContainerMinuteInterval(broken, {
      ...identity, startedAt: NOW, endedAt: NOW + 60_000, recordedAt: NOW,
    })).toMatchObject({ kind: "unavailable" })
    expect(await getTenantContainerMinuteUsage(broken, TENANT_A, { now: NOW })).toMatchObject({ kind: "unavailable" })
    expect(quotaLeaseResponse({ kind: "unavailable", reason: "D1 timeout" }).status).toBe(503)
    expect(quotaReleaseResponse({ kind: "unavailable", reason: "D1 timeout" }).status).toBe(503)
    expect(quotaRenewResponse({ kind: "unavailable", reason: "D1 timeout" }).status).toBe(503)

    const timeoutDb = faultyTenancy(sql => sql.includes("quota_leases")) as unknown as QuotaDatabase
    await seedPolicies({ account: 4, a: 4, b: 4 })
    expect(await acquireQuotaLease(timeoutDb, { ...identity, ttlMs: TTL }, { now: NOW })).toMatchObject({ kind: "unavailable" })
    const rows = await matrixDb().prepare("SELECT COUNT(*) AS count FROM quota_leases").first<{ count: number }>()
    expect(rows?.count).toBe(0)
  })
})
