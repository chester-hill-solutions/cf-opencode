import { env, SELF } from "cloudflare:test"
import { beforeEach, describe, expect, it } from "vitest"
import { tenancyAdminRoute, type TenancyAdminEnv } from "../src/tenancy-admin"

const BASE = "https://harness.test"
const adminEnv = env as unknown as TenancyAdminEnv

function request(method: string, path: string, body?: unknown, token: string | null = "test-token"): Request {
  return new Request(BASE + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function call(method: string, path: string, body?: unknown, token: string | null = "test-token") {
  const response = await tenancyAdminRoute(request(method, path, body, token), adminEnv, new URL(BASE + path))
  if (!response) throw new Error(`tenancy admin did not handle ${method} ${path}`)
  return response
}

async function provisionTenantAndAgents() {
  await call("POST", "/api/tenants", { id: "tenant-ch", slackTeamID: "TCH", name: "Channels" })
  await call("POST", "/api/agents", { id: "agent-ch-a", tenantID: "tenant-ch", name: "Agent CH A" })
  await call("POST", "/api/agents", { id: "agent-ch-b", tenantID: "tenant-ch", name: "Agent CH B" })
}

describe("tenancy admin provisioning", () => {
  // The Miniflare database is shared by the tests in this file.
  beforeEach(async () => {
    await adminEnv.TENANCY?.prepare("DELETE FROM tenants").bind().run()
  })

  it("returns the same tenant and agent on concurrent provisioning retries", async () => {
    const tenant = { id: "race", slackTeamID: "TRACE", name: "Race" }
    const agent = { id: "race-agent", tenantID: tenant.id, name: "Race agent" }
    for (const [resource, input] of [["tenants", tenant], ["agents", agent]] as const) {
      const create = () => call("POST", `/api/${resource}`, input)
      const results = await Promise.all([create(), create()])
      expect(results.map(r => r.status).sort()).toEqual([200, 201])
      const [a, b] = await Promise.all(results.map(r => r.json<Record<string, unknown>>()))
      expect(a).toEqual({ ...b, created: !b?.created })
      expect((await call("POST", `/api/${resource}`, { ...input, name: "Other" })).status).toBe(409)
    }
  })

  it("limits concurrent admissions for one verified agent without changing its sibling or exposing other settings", async () => {
    await provisionTenantAndAgents()
    const path = "/api/tenants/tenant-ch/agents/agent-ch-a/budget"
    const limit = { dailyBudgetUSD: 0.1 }
    expect((await call("PUT", path, limit, "wrong")).status).toBe(401)
    expect((await call("PUT", path.replace("tenant-ch", "other"), limit)).status).toBe(404)
    expect((await call("PUT", path, { ...limit, model: "other/model" })).status).toBe(400)
    expect((await call("PUT", path, { dailyBudgetUSD: -1 })).status).toBe(400)
    const updated = await call("PUT", path, limit)
    expect(updated.status).toBe(200)
    const expected = { tenantID: "tenant-ch", agentID: "agent-ch-a", ...limit }
    expect(await updated.json()).toEqual(expected)
    expect(await (await call("GET", path)).json()).toEqual(expected)
    expect(await (await call("GET", path.replace("ch-a", "ch-b"))).json()).toMatchObject({ dailyBudgetUSD: 0 })
    const reserve = (id: string, agent = "agent-ch-a") =>
      env.SETTINGS.getByName(`tenant:tenant-ch:agent:${agent}`).fetch("https://settings/usage/reserve", {
        method: "POST", body: JSON.stringify({ conversationID: id, reservationID: id, costUSD: 0.1 }),
      })
    const holds = await Promise.all([reserve("first"), reserve("second")])
    expect(holds.map(r => r.status).sort()).toEqual([200, 429])
    expect((await reserve("third", "agent-ch-b")).status).toBe(200)
    expect((await call("PUT", path, { dailyBudgetUSD: 0 })).status).toBe(200)
    expect((await reserve("fourth")).status).toBe(200)
  })

  it("creates, lists and idempotently re-creates a tenant", async () => {
    const created = await call("POST", "/api/tenants", { id: "tenant-a", slackTeamID: "T1", name: "Alpha" })
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({
      created: true, tenant: { id: "tenant-a", slackTeamID: "T1", name: "Alpha" },
    })

    const listed = await call("GET", "/api/tenants")
    expect(listed.status).toBe(200)
    expect(await listed.json()).toMatchObject({ tenants: [{ id: "tenant-a", slackTeamID: "T1", name: "Alpha" }] })

    const again = await call("POST", "/api/tenants", { id: "tenant-a", slackTeamID: "T1", name: "Alpha" })
    expect(again.status).toBe(200)
    expect(await again.json()).toMatchObject({ created: false })

    const conflicting = await call("POST", "/api/tenants", { id: "tenant-a", slackTeamID: "T2", name: "Alpha" })
    expect(conflicting.status).toBe(409)
  })

  it("rejects invalid ids, missing fields and malformed bodies", async () => {
    expect((await call("POST", "/api/tenants", { id: "Bad/../x", slackTeamID: "T1", name: "A" })).status).toBe(400)
    expect((await call("POST", "/api/tenants", { id: "tenant-a", name: "A" })).status).toBe(400)
    expect((await call("POST", "/api/tenants", { id: "tenant-a", slackTeamID: "T1" })).status).toBe(400)
    const malformed = await tenancyAdminRoute(
      new Request(BASE + "/api/tenants", { method: "POST", headers: { authorization: "Bearer test-token" }, body: "{" }),
      adminEnv, new URL(BASE + "/api/tenants"),
    )
    expect(malformed?.status).toBe(400)
  })

  it("creates agents under a tenant, lists them and stays idempotent", async () => {
    await call("POST", "/api/tenants", { id: "tenant-ag", slackTeamID: "TAG", name: "Agents" })
    const create = { id: "agent-ag", tenantID: "tenant-ag", name: "Agent AG", model: "opencode/x" }
    const created = await call("POST", "/api/agents", create)
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({
      created: true, agent: { id: "agent-ag", tenantID: "tenant-ag", name: "Agent AG", model: "opencode/x" },
    })

    const again = await call("POST", "/api/agents", create)
    expect(again.status).toBe(200)
    expect(await again.json()).toMatchObject({ created: false })

    const listed = await call("GET", "/api/agents?tenantID=tenant-ag")
    expect(await listed.json()).toMatchObject({ agents: [{ id: "agent-ag", tenantID: "tenant-ag" }] })

    expect((await call("POST", "/api/agents", { id: "agent-missing", tenantID: "missing", name: "B" })).status).toBe(404)
    expect((await call("GET", "/api/agents?tenantID=bad/id")).status).toBe(400)
  })

  it("settles simultaneous Slack channel claims without overwriting the winner", async () => {
    await provisionTenantAndAgents()
    const bind = (agent: string) => call("PUT", `/api/agents/agent-ch-${agent}/channels`, { channelID: "CRACE" })
    const responses = await Promise.all([bind("a"), bind("a"), bind("b"), bind("b")])
    expect(responses.map(r => r.status).sort()).toEqual([200, 201, 409, 409])
    const successes = await Promise.all(responses.filter(r => r.ok).map(r => r.json<{ channel: unknown }>()))
    expect(successes[0]?.channel).toEqual(successes[1]?.channel)
  })

  it("binds a Slack channel once per agent", async () => {
    await provisionTenantAndAgents()
    const bound = await call("PUT", "/api/agents/agent-ch-a/channels", { channelID: "CCH" })
    expect(bound.status).toBe(201)
    expect(await bound.json()).toMatchObject({
      created: true, channel: { slackTeamID: "TCH", channelID: "CCH", agentID: "agent-ch-a" },
    })

    const again = await call("PUT", "/api/agents/agent-ch-a/channels", { channelID: "CCH" })
    expect(again.status).toBe(200)
    expect(await again.json()).toMatchObject({ created: false })

    const moved = await call("PUT", "/api/agents/agent-ch-b/channels", { channelID: "CCH" })
    expect(moved.status).toBe(409)

    const listed = await call("GET", "/api/agents/agent-ch-a/channels")
    expect(await listed.json()).toMatchObject({ channels: [{ slackTeamID: "TCH", channelID: "CCH", agentID: "agent-ch-a" }] })

    expect((await call("PUT", "/api/agents/agent-ch-a/channels", { channelID: "bad/channel" })).status).toBe(400)
    expect((await call("GET", "/api/agents/missing/channels")).status).toBe(404)
    expect((await call("DELETE", "/api/agents/agent-ch-a/channels?channelID=CCH")).status).toBe(204)
    expect(await (await call("GET", "/api/agents/agent-ch-a/channels")).json()).toMatchObject({ channels: [] })
  })

  it("requires the existing API token and a tenancy database", async () => {
    expect((await call("GET", "/api/tenants", undefined, null)).status).toBe(401)
    expect((await call("GET", "/api/tenants", undefined, "wrong")).status).toBe(401)

    const noToken = await tenancyAdminRoute(request("GET", "/api/tenants"), { TENANCY: adminEnv.TENANCY }, new URL(BASE + "/api/tenants"))
    expect(noToken?.status).toBe(503)
    const noDatabase = await tenancyAdminRoute(request("GET", "/api/tenants"), { OPERATOR_TOKEN: "test-token" }, new URL(BASE + "/api/tenants"))
    expect(noDatabase?.status).toBe(503)
  })

  it("leaves unrelated paths to the ordinary route table", async () => {
    expect(await tenancyAdminRoute(request("GET", "/api/conversations"), adminEnv, new URL(BASE + "/api/conversations"))).toBeUndefined()
  })

  it("is reachable through the Worker API behind the shared bearer", async () => {
    const created = await SELF.fetch(BASE + "/api/tenants", {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ id: "tenant-wired", slackTeamID: "TW", name: "Wired" }),
    })
    expect(created.status).toBe(201)
    const listed = await SELF.fetch(BASE + "/api/tenants", { headers: { authorization: "Bearer test-token" } })
    expect(listed.status).toBe(200)
    const body = await listed.json() as { tenants: Array<{ id: string }> }
    expect(body.tenants.map(tenant => tenant.id)).toContain("tenant-wired")
    expect((await SELF.fetch(BASE + "/api/tenants")).status).toBe(401)
  })
})
