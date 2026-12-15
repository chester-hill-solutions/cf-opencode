import { describe, expect, test } from "bun:test"
import { REQUIRED_MIGRATIONS } from "./preflight"
import { readAppliedMigrations, tableExists } from "./d1"
import { HttpClient } from "./http"
import {
  SeedError, applyQuotaPolicies, bindChannel, createUnknownKeyToken, deleteAccountQuotaPolicy,
  insertStagingLease, mintKey, resetQuotaSeed, seedAgent, seedTenant,
} from "./seed"
import { FakeD1 } from "./test-fakes"

describe("seed D1 helpers", () => {
  test("seeds and resets policies, leases and migration metadata", async () => {
    const db = new FakeD1()
    db.migrations = [...REQUIRED_MIGRATIONS]
    expect(await readAppliedMigrations(db)).toEqual([...REQUIRED_MIGRATIONS])
    expect(await tableExists(db, "api_keys")).toBe(true)
    expect(await tableExists(db, "missing_table")).toBe(false)

    await applyQuotaPolicies(db, {
      account: { maxContainers: 4 },
      tenants: [{ tenantID: "g1a", maxContainers: 2, containerMinutesDaily: 30, usageUSDaily: 1.5 }],
      agents: [{ tenantID: "g1a", agentID: "a1", maxContainers: 1 }],
    })
    expect(db.account?.maxContainers).toBe(4)
    expect(db.tenants.get("g1a")).toMatchObject({ maxContainers: 2, containerMinutesDaily: 30, usageUSDaily: 1.5 })
    expect(db.agents.get("a1")).toMatchObject({ tenantID: "g1a", maxContainers: 1 })

    await insertStagingLease(db, { leaseID: "lease-1", tenantID: "g1a", agentID: "a1", now: 1_000, ttlMs: 60_000 })
    expect(db.activeLeases(2_000)).toHaveLength(1)
    expect(db.activeLeases(2_000)[0]).toMatchObject({ lease_id: "lease-1", expires_at: 61_000 })
    expect(db.statements.some(statement => statement.sql.includes("INSERT INTO quota_leases"))).toBe(true)

    await deleteAccountQuotaPolicy(db)
    expect(db.account).toBeUndefined()
    await resetQuotaSeed(db)
    expect(db.tenants.size).toBe(0)
    expect(db.leases).toEqual([])
    const unknown = createUnknownKeyToken()
    expect(unknown).toMatch(/^ska_v1_[0-9a-f]{24}_[A-Za-z0-9_-]{43}$/)
  })
})

describe("seed HTTP helpers", () => {
  test("sends operator provisioning payloads and surfaces typed failures without leaking bodies", async () => {
    const requests: Array<{ method: string; path: string; body: unknown; auth: string | null }> = []
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: async request => {
        const url = new URL(request.url)
        const body = request.method === "GET" ? undefined : await request.json().catch(() => undefined)
        requests.push({ method: request.method, path: url.pathname, body, auth: request.headers.get("authorization") })
        if (url.pathname === "/api/tenants" && (body as { id?: string })?.id === "bad") {
          return Response.json({ error: "conflict detail must not leak", code: "tenant_conflict" }, { status: 409 })
        }
        if (url.pathname.endsWith("/keys")) {
          return url.pathname.includes("missing")
            ? Response.json({ error: "not found" }, { status: 404 })
            : Response.json({
              apiKey: { id: "a".repeat(24), tenantID: "g1a", agentID: null, scopeKind: "tenant", capabilities: ["conversations:read"] },
              token: "ska_v1_" + "a".repeat(24) + "_" + "b".repeat(43),
            }, { status: 201 })
        }
        return Response.json({ ok: true, created: true }, { status: 201 })
      },
    })
    try {
      const client = new HttpClient({ baseUrl: `http://127.0.0.1:${server.port}` })
      await seedTenant(client, "operator-token", { id: "g1a", slackTeamID: "TG1A", name: "A" })
      await seedAgent(client, "operator-token", { id: "a1", tenantID: "g1a", name: "A1" })
      await bindChannel(client, "operator-token", { agentID: "a1", channelID: "CG1A1" })
      const key = await mintKey(client, "operator-token", { tenantID: "g1a", name: "key", scope: { kind: "tenant" } })
      expect(key.keyID).toBe("a".repeat(24))
      expect(key.token.startsWith("ska_v1_")).toBe(true)
      expect(requests.every(item => item.auth === "Bearer operator-token")).toBe(true)
      expect(requests[2]).toMatchObject({ method: "PUT", path: "/api/agents/a1/channels", body: { channelID: "CG1A1" } })
      await expect(mintKey(client, "operator-token", {
        tenantID: "missing", name: "key", scope: { kind: "tenant" },
      })).rejects.toBeInstanceOf(SeedError)
      await expect(seedTenant(client, "operator-token", { id: "bad", slackTeamID: "TB", name: "B" }))
        .rejects.toMatchObject({ code: "tenant_conflict" })
    } finally {
      server.stop(true)
    }
  })
})
