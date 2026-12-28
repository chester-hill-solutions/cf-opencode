import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { authority } from "./fixtures/quota-authority"
import {
  acquireQuotaLease, releaseQuotaLease, renewQuotaLease, setAccountQuotaPolicy,
  setTenantQuotaPolicy, sweepExpiredQuotaLeases,
} from "../src/tenancy-quota"
import { preflightQuotaAdmission, reserveQuotaUsageHold, releaseQuotaUsageHold } from "../src/tenancy-quota-integration"

test("quota admission, contention and expiry have bounded D1 requests", async () => {
  const sql = new Database(":memory:")
  try {
    const calls = { statements: 0, requests: 0 }
    const db = authority(sql, calls)
    const now = 1_800_000_000_000
    const owner = { tenantID: "tenant", agentID: "agent", leaseID: "first" }
    const other = { ...owner, leaseID: "second" }
    sql.run("INSERT INTO tenants VALUES ('tenant','tenant','tenant',?)", [now])
    sql.run("INSERT INTO agents (id, tenant_id, name, created_at) VALUES ('agent','tenant','agent',?)", [now])
    await setAccountQuotaPolicy(db, { maxContainers: 1 }, { now })
    await setTenantQuotaPolicy(db, owner.tenantID, { maxContainers: 1 }, { now })

    function cost(label: string, statements: number, requests = statements) {
      expect(calls, label).toEqual({ statements, requests })
      calls.statements = calls.requests = 0
    }
    calls.statements = calls.requests = 0
    expect(await preflightQuotaAdmission(db, owner, { now })).toEqual({ kind: "allowed" })
    cost("preflight", 3)
    const hold = { ...owner, holdID: "budget", amountUSD: 0.1 }
    expect((await reserveQuotaUsageHold(db, hold, { now })).kind).toBe("held")
    cost("uncapped hold check", 4)
    expect(sql.query("SELECT COUNT(*) AS n FROM quota_usage_holds").get()).toEqual({ n: 0 })
    await setTenantQuotaPolicy(db, owner.tenantID, { maxContainers: 1, usageUSDaily: 1 }, { now })
    calls.statements = calls.requests = 0
    expect(await preflightQuotaAdmission(db, owner, { now })).toEqual({ kind: "allowed" })
    cost("preflight with USD ceiling", 5)
    expect((await reserveQuotaUsageHold(db, hold, { now })).kind).toBe("held")
    cost("hold", 2)
    expect((await reserveQuotaUsageHold(db, hold, { now })).kind).toBe("held")
    cost("replayed hold", 1)
    const first = await acquireQuotaLease(db, owner, { now })
    expect(first).toMatchObject({ kind: "granted", refreshed: false, active: { account: 1, tenant: 1, agent: 1 } })
    cost("grant", 3)
    expect(await acquireQuotaLease(db, owner, { now })).toMatchObject({ kind: "granted", refreshed: true })
    cost("refresh", 3)
    expect((await preflightQuotaAdmission(db, other, { now })).kind).toBe("refused")
    cost("busy preflight", 1)
    expect((await acquireQuotaLease(db, other, { now })).kind).toBe("refused")
    cost("lost race", 4)
    const renewal = await renewQuotaLease(db, owner, { now: now + 1 })
    if (renewal.kind !== "renewed") throw new Error(renewal.kind)
    cost("renew", 3)
    const expiry = { now: renewal.lease.expiresAt }
    expect(await sweepExpiredQuotaLeases(db, expiry)).toEqual({ kind: "ok", expired: 1 })
    cost("sweep", 2, 1)
    expect(await acquireQuotaLease(db, other, expiry)).toMatchObject({ kind: "granted", refreshed: false })
    cost("recover", 3)
    expect(await releaseQuotaLease(db, other, { now: expiry.now + 1 })).toEqual({ kind: "released", released: true })
    cost("release", 2, 1)
    expect(await releaseQuotaUsageHold(db, hold)).toEqual({ kind: "released", released: true })
    cost("release hold", 1)
    expect(sql.query("SELECT SUM(duration_ms) AS duration FROM container_minute_intervals").get())
      .toEqual({ duration: expiry.now - now + 1 })
  } finally {
    sql.close()
  }
})
