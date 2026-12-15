import { env, runInDurableObject } from "cloudflare:test"
import { beforeEach, describe, expect, it } from "vitest"
import { agentSettingsName } from "../src/vault"
import {
  A1, A2, B1, B2, CHANNEL_A1, CHANNEL_A2, CHANNEL_B1, TENANT_A,
  TEAM_A, agentScope, bearer, callWorker, channelScope, conversation, conversationPath,
  conversationSpy, issueKey, prepareIsolationMatrix, tenantScope, type ConversationCall,
} from "./helpers/isolation-matrix"

const KEY_A1 = conversation(A1, `${CHANNEL_A1}:thread-1`)
const KEY_A2 = conversation(A2, `${CHANNEL_A2}:thread-2`)
const KEY_B1 = conversation(B1, `${CHANNEL_B1}:thread-1`)
const KEY_B2 = conversation(B2, `${CHANNEL_B1}:thread-2`)

beforeEach(async () => {
  await prepareIsolationMatrix()
})

async function seedState(key: string, marker: string): Promise<void> {
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
    await state.storage.put("state", {
      seen: [marker], pending: {}, phase: "idle", sessionID: marker,
    })
  })
}

async function seedRegistry(keys: string[]): Promise<void> {
  const global = env.SETTINGS.getByName("global")
  for (const key of keys) {
    const response = await global.fetch("https://settings/conversations", {
      method: "POST", body: JSON.stringify({ key }),
    })
    expect(response.ok).toBe(true)
  }
}

async function seedBudget(agent: typeof A1, dailyBudgetUSD: number): Promise<void> {
  const response = await env.SETTINGS.getByName(agentSettingsName(agent)).fetch("https://settings/put", {
    method: "POST", body: JSON.stringify({ dailyBudgetUSD }),
  })
  expect(response.ok).toBe(true)
}

describe("R1-9 state, events and listing isolation", () => {
  it("denies every cross-tenant state, context, turn, reply, event, question and letter route before the Durable Object", async () => {
    const calls: ConversationCall[] = []
    const spy = { CONVERSATION: conversationSpy(calls) }
    const tenantKey = await issueKey(tenantScope(TENANT_A))
    const agentKey = await issueKey(agentScope(A1))
    const channelKey = await issueKey(channelScope(A1, TEAM_A, CHANNEL_A1))

    const routes: Array<{ suffix: string; method?: string; body?: unknown; operatorOnly?: boolean }> = [
      { suffix: "" },
      { suffix: "context" },
      { suffix: "turns" },
      { suffix: "turns/turn_1" },
      { suffix: "turns/turn_1/reply" },
      { suffix: "events" },
      { suffix: "questions" },
      { suffix: "messages/replay", method: "POST", body: { text: "replay" } },
      { suffix: "permissions/p1", method: "POST", body: { decision: "reject" } },
      { suffix: "questions/q1", method: "POST", body: { turnID: "turn_1", decision: "once" } },
      { suffix: "turns/turn_1/cancel", method: "POST", body: {} },
      { suffix: "messages", method: "POST", body: { text: "cross-tenant", delivery: "steer" } },
      { suffix: "debug", operatorOnly: true },
      { suffix: "debug/messages", operatorOnly: true },
      { suffix: "debug/providers", operatorOnly: true },
    ]

    for (const token of [tenantKey, agentKey, channelKey]) {
      for (const route of routes) {
        const init: RequestInit = route.method
          ? bearer(token, route.method, route.body)
          : { ...bearer(token), headers: { ...bearer(token).headers, ...(route.suffix === "events" ? { "last-event-id": "77" } : {}) } }
        const response = await callWorker(conversationPath(KEY_B1, route.suffix), init, spy)
        expect(response.status).toBe(403)
        const body = await response.json() as { code?: string; error?: string }
        expect(body.code).toBe(route.operatorOnly ? "operator_required" : "conversation_scope_denied")
        expect(JSON.stringify(body)).not.toContain("only-b")
      }
    }
    expect(calls).toHaveLength(0)

    const existing = await callWorker(conversationPath(KEY_B1), bearer(tenantKey), spy)
    const absent = await callWorker(conversationPath(KEY_B2), bearer(tenantKey), spy)
    expect(existing.status).toBe(absent.status)
    expect(await existing.json()).toEqual(await absent.json())

    // Positive control: B reads its own stream with Last-Event-ID forwarded, and A's attempt never reaches the DO.
    expect(calls).toHaveLength(0)
    expect((await callWorker(conversationPath(KEY_B1, "events"), {
      ...bearer(tenantKey),
      headers: { ...bearer(tenantKey).headers, "last-event-id": "41" },
    }, spy)).status).toBe(403)
    expect(calls).toHaveLength(0)
    const bKey = await issueKey(tenantScope("iso-b"))
    const events = await callWorker(conversationPath(KEY_B1, "events"), {
      ...bearer(bKey),
      headers: { ...bearer(bKey).headers, "last-event-id": "41" },
    }, spy)
    expect(events.status).toBe(200)
    expect(calls).toHaveLength(1)
    const eventCall = calls[0]
    expect(eventCall).toMatchObject({ key: KEY_B1, path: "/events" })
    expect(eventCall?.headers.get("last-event-id")).toBe("41")
  })

  it("keeps real Durable Object state isolated between tenants and sibling agents", async () => {
    await seedState(KEY_A1, "marker-only-a1")
    await seedState(KEY_A2, "marker-only-a2")
    await seedState(KEY_B1, "marker-only-b1")
    const tenantKeyA = await issueKey(tenantScope(TENANT_A))
    const agentKeyA1 = await issueKey(agentScope(A1))
    const tenantKeyB = await issueKey(tenantScope("iso-b"))

    const ownA = await callWorker(conversationPath(KEY_A1), bearer(tenantKeyA))
    expect(ownA.status).toBe(200)
    const ownAText = await ownA.text()
    expect(ownAText).toContain("marker-only-a1")
    expect(ownAText).not.toContain("marker-only-a2")
    expect(ownAText).not.toContain("marker-only-b1")

    const siblingA = await callWorker(conversationPath(KEY_A2), bearer(agentKeyA1))
    expect(siblingA.status).toBe(403)
    expect(await siblingA.text()).not.toContain("marker-only-a2")

    const cross = await callWorker(conversationPath(KEY_B1), bearer(tenantKeyA))
    expect(cross.status).toBe(403)
    expect(await cross.text()).not.toContain("marker-only-b1")

    const ownB = await callWorker(conversationPath(KEY_B1), bearer(tenantKeyB))
    expect(ownB.status).toBe(200)
    const ownBText = await ownB.text()
    expect(ownBText).toContain("marker-only-b1")
    expect(ownBText).not.toContain("marker-only-a1")
  })

  it("filters registry, usage and preferences to the key's tenant/agent/channel scope", async () => {
    await seedRegistry([KEY_A1, KEY_A2, KEY_B1, "CISOA1:legacy"])
    await seedBudget(A1, 11)
    await seedBudget(A2, 33)
    await seedBudget(B1, 22)

    const tenantA = await issueKey(tenantScope(TENANT_A))
    const agentA1 = await issueKey(agentScope(A1))
    const channelA1 = await issueKey(channelScope(A1, TEAM_A, CHANNEL_A1))
    const tenantB = await issueKey(tenantScope("iso-b"))

    const list = async (token: string) => {
      const response = await callWorker("/api/conversations", bearer(token))
      expect(response.status).toBe(200)
      return (await response.json() as { conversations: Array<{ key: string }> }).conversations.map(item => item.key).sort()
    }
    expect(await list(tenantA)).toEqual([KEY_A1, KEY_A2].sort())
    expect(await list(agentA1)).toEqual([KEY_A1])
    expect(await list(channelA1)).toEqual([KEY_A1])
    expect(await list(tenantB)).toEqual([KEY_B1])

    const usage = async (path: string, token: string, status = 200) => {
      const response = await callWorker(path, bearer(token))
      expect(response.status).toBe(status)
      return await response.json() as Record<string, unknown>
    }
    expect(await usage("/api/usage", agentA1)).toMatchObject({ budgetUSD: 11 })
    expect(await usage("/api/usage", tenantA)).toMatchObject({ budgetUSD: 11 })
    expect(await usage("/api/usage?agentID=iso-a2", tenantA)).toMatchObject({ budgetUSD: 33 })
    expect(await usage("/api/usage", tenantB)).toMatchObject({ budgetUSD: 22 })
    const crossUsage = await usage("/api/usage?agentID=iso-b1", tenantA, 403)
    expect(crossUsage).toMatchObject({ code: "conversation_scope_denied" })
    const siblingUsage = await usage("/api/usage?agentID=iso-a2", agentA1, 403)
    expect(siblingUsage).toMatchObject({ code: "conversation_scope_denied" })
    const unknownTenantUsage = await usage("/api/usage?agentID=iso-b2", tenantA, 403)
    expect(unknownTenantUsage).toMatchObject({ code: "conversation_scope_denied" })

    const preferences = async (path: string, token: string, init: RequestInit = {}) => {
      const response = await callWorker(path, { ...bearer(token), ...init, headers: { ...bearer(token).headers, ...(init.headers as Record<string, string> | undefined) } })
      return response
    }
    const viewA1 = await (await preferences("/api/agent/preferences", agentA1)).json() as Record<string, unknown>
    expect(viewA1).toMatchObject({ dailyBudgetUSD: 11, pollSeconds: 2 })
    const viewB1 = await (await preferences("/api/agent/preferences", tenantB)).json() as Record<string, unknown>
    expect(viewB1).toMatchObject({ dailyBudgetUSD: 22, pollSeconds: 2 })
    const ignoredQuery = await (await preferences("/api/agent/preferences?agentID=iso-a2", agentA1)).json() as Record<string, unknown>
    expect(ignoredQuery).toMatchObject({ dailyBudgetUSD: 11 })
    const crossPreferences = await preferences("/api/agent/preferences?agentID=iso-b1", tenantA)
    expect(crossPreferences.status).toBe(403)
    expect(await crossPreferences.json()).toMatchObject({ code: "conversation_scope_denied" })

    const update = await preferences("/api/agent/preferences", agentA1, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceRepo: viewA1.workspaceRepo, workspaceBranch: viewA1.workspaceBranch,
        model: viewA1.model, pollSeconds: 7, streaming: viewA1.streaming,
        expectedVersion: viewA1.version,
        internet: { mode: "off", hosts: [] },
      }),
    })
    expect(update.status).toBe(200)
    const updated = await update.json() as Record<string, unknown>
    expect(updated).toMatchObject({ pollSeconds: 7, internet: { mode: "off", hosts: [] } })

    // Sibling and B settings are untouched by A's write.
    const viewAgainA1 = await (await preferences("/api/agent/preferences", agentA1)).json() as Record<string, unknown>
    expect(viewAgainA1).toMatchObject({ pollSeconds: 7, internet: { mode: "off", hosts: [] }, dailyBudgetUSD: 11 })
    const viewA2 = await (await preferences("/api/agent/preferences?agentID=iso-a2", tenantA)).json() as Record<string, unknown>
    expect(viewA2).toMatchObject({ pollSeconds: 2, dailyBudgetUSD: 33 })
    const viewAgainB1 = await (await preferences("/api/agent/preferences", tenantB)).json() as Record<string, unknown>
    expect(viewAgainB1).toMatchObject({ pollSeconds: 2, dailyBudgetUSD: 22 })

    for (const path of [
      "/api/settings", "/api/metrics", "/api/leases", "/api/alerts", "/api/health", "/api/onboarding/status",
    ]) {
      const response = await callWorker(path, bearer(tenantA))
      expect(response.status).toBe(403)
      const body = await response.text()
      expect(body).toContain("operator_required")
      expect(body).not.toContain("iso-b1")
      expect(body).not.toContain("22")
    }
    expect((await callWorker("/api/tenants", bearer(tenantA))).status).toBe(401)
    expect((await callWorker("/api/agents", bearer(tenantA))).status).toBe(401)
  })
})
