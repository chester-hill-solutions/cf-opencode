import { beforeAll, beforeEach, describe, expect, it } from "vitest"
import { env } from "cloudflare:test"
import worker from "../src/index"
import type { Env } from "../src/env"
import { createApiKey, authenticateApiKey, getApiKey, revokeApiKey, type ApiKeyCapability, type ApiKeyScope, type ApiKeysDatabase } from "../src/api-keys"
import { authorizeConversationKey, conversationCapability } from "../src/api-key-scope"
import { bearerOutcome } from "../src/auth-session"
import { applyMigration } from "./helpers/tenancy-schema"
// @ts-expect-error SQL text asset applied by the test harness
import apiKeysMigration from "../migrations/0004_api_keys.sql?raw"

const db = () => env.TENANCY as unknown as ApiKeysDatabase
const d1 = () => env.TENANCY as unknown as D1Database
const ORIGIN = "https://harness.test"
const OPERATOR = "operator-secret-token"

const now = Date.now()
const tenantA = "tenant-enforce-a"
const tenantB = "tenant-enforce-b"
const agentA1 = "agent-a1"
const agentA2 = "agent-a2"
const agentB1 = "agent-b1"
const allCaps: ApiKeyCapability[] = [
  "conversations:read", "conversations:submit", "conversations:control", "settings:write", "usage:read", "keys:manage",
]

function tenantScope(tenantID = tenantA): ApiKeyScope {
  return { kind: "tenant", tenantID, agentID: null, slackTeamID: null, channelID: null }
}
function agentScope(tenantID = tenantA, agentID = agentA1): ApiKeyScope {
  return { kind: "agent", tenantID, agentID, slackTeamID: null, channelID: null }
}
function channelScope(tenantID = tenantA, agentID = agentA1, team = "TA", channel = "CA1"): ApiKeyScope {
  return { kind: "channel", tenantID, agentID, slackTeamID: team, channelID: channel }
}
function creator(scope: ApiKeyScope = tenantScope(), capabilities: ApiKeyCapability[] = allCaps) {
  return { actorID: "operator:test", scope, capabilities }
}
const conv = (tenant: string, agent: string, suffix: string) => `tenant:${tenant}:agent:${agent}:${suffix}`

async function issue(scope: ApiKeyScope = tenantScope(), capabilities: ApiKeyCapability[] = allCaps, name = "test key") {
  const result = await createApiKey(db(), creator(tenantScope(scope.tenantID)), { name, scope, capabilities })
  return result
}

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    OPERATOR_TOKEN: OPERATOR,
    TENANCY: env.TENANCY,
    ...overrides,
  } as Env
}

function fakeConversation(calls: string[]) {
  return {
    getByName(key: string) {
      return { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : input.href)
        calls.push(key + " " + (init?.method ?? "GET") + " " + url.pathname)
        return Response.json({ ok: true, path: url.pathname })
      } }
    },
  } as unknown as Env["CONVERSATION"]
}

async function callApi(path: string, init: RequestInit = {}, overrides: Partial<Env> = {}) {
  return worker.fetch(new Request(ORIGIN + path, init), testEnv(overrides), { waitUntil() {} } as unknown as ExecutionContext)
}

function bearer(token: string, method = "GET", body?: unknown): RequestInit {
  return {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

beforeAll(async () => {
  await applyMigration(d1() as unknown as Parameters<typeof applyMigration>[0], apiKeysMigration)
  await d1().prepare("DELETE FROM api_keys").bind().run()
  await d1().prepare("DELETE FROM channel_bindings").bind().run()
  await d1().prepare("DELETE FROM agents").bind().run()
  await d1().prepare("DELETE FROM tenants").bind().run()
  const statements: Array<[string, ...unknown[]]> = [
    ["INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4)", tenantA, "TA", "Tenant A", now],
    ["INSERT INTO tenants (id, slack_team_id, name, created_at) VALUES (?1, ?2, ?3, ?4)", tenantB, "TB", "Tenant B", now],
    ["INSERT INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)", agentA1, tenantA, "A1", now],
    ["INSERT INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)", agentA2, tenantA, "A2", now],
    ["INSERT INTO agents (id, tenant_id, name, created_at) VALUES (?1, ?2, ?3, ?4)", agentB1, tenantB, "B1", now],
    ["INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at) VALUES (?1, ?2, ?3, ?4)", "TA", "CA1", agentA1, now],
    ["INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at) VALUES (?1, ?2, ?3, ?4)", "TA", "CA2", agentA2, now],
    ["INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at) VALUES (?1, ?2, ?3, ?4)", "TB", "CB1", agentB1, now],
  ]
  for (const [sql, ...values] of statements) await d1().prepare(sql).bind(...values).run()
})

beforeEach(async () => {
  await d1().prepare("DELETE FROM api_keys").bind().run()
})

describe("hashed bearer authentication", () => {
  it("resolves a live key on every request and fails closed on revocation, expiry and missing D1", async () => {
    const created = await issue(tenantScope(), ["conversations:read"], "auth")
    const headers = { authorization: `Bearer ${created.token}` }
    const ok = await callApi(`/api/conversations/${encodeURIComponent(conv(tenantA, agentA1, "CA1:1"))}`, { headers }, { CONVERSATION: fakeConversation([]) })
    expect(ok.status).toBe(200)
    const auth = await authenticateApiKey(db(), created.token)
    expect(auth.ok).toBe(true)
    const row = await getApiKey(db(), tenantA, created.apiKey.id)
    expect(row?.lastUsedAt).not.toBeNull()

    await revokeApiKey(db(), creator(), { tenantID: tenantA, id: created.apiKey.id })
    const denied = await callApi(`/api/conversations/${encodeURIComponent(conv(tenantA, agentA1, "CA1:1"))}`, { headers }, { CONVERSATION: fakeConversation([]) })
    expect(denied.status).toBe(401)
    expect(await denied.json()).toMatchObject({ code: "revoked" })

    const expired = await createApiKey(db(), creator(), {
      name: "short", scope: tenantScope(), capabilities: ["conversations:read"], expiresAt: Date.now() + 60_000,
    })
    expect((await callApi(`/api/conversations/${encodeURIComponent(conv(tenantA, agentA1, "CA1:1"))}`, bearer(expired.token), { CONVERSATION: fakeConversation([]) })).status).toBe(200)
    await d1().prepare("UPDATE api_keys SET expires_at = ?1 WHERE id = ?2").bind(Date.now() - 1, expired.apiKey.id).run()
    const expiredResponse = await callApi(`/api/conversations/${encodeURIComponent(conv(tenantA, agentA1, "CA1:1"))}`, bearer(expired.token), { CONVERSATION: fakeConversation([]) })
    expect(expiredResponse.status).toBe(401)
    expect(await expiredResponse.json()).toMatchObject({ code: "expired" })

    const unavailable = await callApi(`/api/conversations/${encodeURIComponent(conv(tenantA, agentA1, "CA1:1"))}`, { headers }, { TENANCY: undefined })
    expect(unavailable.status).toBe(503)
    expect(await unavailable.json()).toMatchObject({ code: "api_keys_unavailable" })
  })

  it("rejects operator tokens and the retired API_TOKEN on tenant routes while keeping the operator token for operator routes", async () => {
    const key = await issue(tenantScope(), ["conversations:read"])
    const namespaced = `/api/conversations/${encodeURIComponent(conv(tenantA, agentA1, "CA1:1"))}`
    const calls: string[] = []
    const operatorOnTenant = await callApi(namespaced, bearer(OPERATOR), { CONVERSATION: fakeConversation(calls) })
    expect(operatorOnTenant.status).toBe(403)
    expect(await operatorOnTenant.json()).toMatchObject({ code: "operator_token_not_allowed" })
    expect(calls).toEqual([])

    // The old env name is neither read nor accepted anywhere.
    const oldHealth = await callApi("/api/health", bearer(OPERATOR), { OPERATOR_TOKEN: undefined, API_TOKEN: OPERATOR } as unknown as Partial<Env>)
    expect(oldHealth.status).toBe(401)
    const health = await callApi("/api/health", bearer(OPERATOR))
    expect(health.status).toBe(503) // test env has no VAULT/auth config; authorization passed
    const wrong = await callApi("/api/health", bearer("wrong"))
    expect(wrong.status).toBe(401)
    const keyOnHealth = await callApi("/api/health", bearer(key.token))
    expect(keyOnHealth.status).toBe(403)

    const legacyOperator = await callApi("/api/conversations/legacy%3Athread", bearer(OPERATOR), { CONVERSATION: fakeConversation(calls) })
    expect(legacyOperator.status).toBe(403)
    expect(await legacyOperator.json()).toMatchObject({ code: "operator_token_not_allowed" })
    const legacyOperatorWrite = await callApi("/api/conversations/legacy%3Athread/messages", bearer(OPERATOR, "POST", { text: "hi" }), { CONVERSATION: fakeConversation(calls) })
    expect(legacyOperatorWrite.status).toBe(403)
    expect(await legacyOperatorWrite.json()).toMatchObject({ code: "operator_token_not_allowed" })
    expect(calls).toEqual([])
    const operatorLegacyDebug = await callApi("/api/conversations/legacy%3Athread/debug", bearer(OPERATOR), { CONVERSATION: fakeConversation(calls) })
    expect(operatorLegacyDebug.status).toBe(200)
    expect(calls).toHaveLength(1)

    const operatorOutcome = await bearerOutcome(`Bearer ${OPERATOR}`, { OPERATOR_TOKEN: OPERATOR, TENANCY: env.TENANCY })
    expect(operatorOutcome).toEqual({ ok: true, actor: { kind: "operator" } })
  })

  it("checks live channel-binding ownership and capabilities on token resolution", async () => {
    const channel = await issue(channelScope(tenantA, agentA1, "TA", "CA1"), ["conversations:read"])
    expect((await authenticateApiKey(db(), channel.token)).ok).toBe(true)
    await d1().prepare("DELETE FROM channel_bindings WHERE slack_team_id = 'TA' AND channel_id = 'CA1'").run()
    const result = await authenticateApiKey(db(), channel.token)
    expect(result).toEqual({ ok: false, reason: "ownership_unavailable" })
    await d1().prepare("INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at) VALUES ('TA', 'CA1', ?1, ?2)")
      .bind(agentA1, now).run()
  })
})

describe("conversation scope guard and capabilities", () => {
  it("applies message admission to the verified key before routing to the conversation", async () => {
    const first = await issue(tenantScope(), ["conversations:submit"])
    const second = await issue(tenantScope(), ["conversations:submit"])
    const calls: string[] = []
    const used = new Set<string>()
    const overrides = {
      CONVERSATION: fakeConversation(calls),
      API_RATE_LIMIT: { async limit({ key }: { key: string }) {
        const success = !used.has(key)
        used.add(key)
        return { success }
      } },
    }
    const path = `/api/conversations/${encodeURIComponent(conv(tenantA, agentA1, "CA1:1"))}/messages`
    const submit = (token: string) => callApi(path, bearer(token, "POST", { text: "hi" }), overrides)
    expect((await submit(first.token)).status).toBe(200)
    expect((await submit(first.token)).status).toBe(429)
    expect((await submit(second.token)).status).toBe(200)
    expect(calls).toHaveLength(2)
  })

  it("classifies operations and denies legacy, cross-scope and under-privileged access before DO routing", async () => {
    expect(conversationCapability("GET", [])).toBe("conversations:read")
    expect(conversationCapability("POST", ["messages"], "queue")).toBe("conversations:submit")
    expect(conversationCapability("POST", ["messages"], "steer")).toBe("conversations:control")
    expect(conversationCapability("POST", ["turns", "turn_1", "cancel"])).toBe("conversations:control")
    expect(conversationCapability("PUT", ["workspace", "repository"])).toBe("settings:write")

    const readKey = await issue(tenantScope(), ["conversations:read"])
    const submitKey = await issue(tenantScope(), ["conversations:submit"])
    const controlKey = await issue(tenantScope(), ["conversations:control"])
    const agentKey = await issue(agentScope(tenantA, agentA1), allCaps)
    const channelKey = await issue(channelScope(tenantA, agentA1, "TA", "CA1"), allCaps)

    expect(authorizeConversationKey("legacy:thread", { scope: tenantScope(), capabilities: ["conversations:read"] })).toMatchObject({ code: "conversation_key_not_tenant_scoped" })
    expect(authorizeConversationKey(conv(tenantB, agentB1, "CB1:1"), { scope: tenantScope(), capabilities: ["conversations:read"] })).toMatchObject({ code: "conversation_scope_denied" })
    expect(authorizeConversationKey(conv(tenantA, agentA2, "CA2:1"), { scope: agentScope(tenantA, agentA1), capabilities: ["conversations:read"] })).toMatchObject({ code: "conversation_scope_denied" })
    expect(authorizeConversationKey(conv(tenantA, agentA1, "CA1:1"), { scope: channelScope(tenantA, agentA1, "TA", "CA1"), capabilities: ["conversations:read"] })).toBeUndefined()
    expect(authorizeConversationKey(conv(tenantA, agentA1, "CA1:dm"), { scope: channelScope(tenantA, agentA1, "TA", "CA1"), capabilities: ["conversations:read"] })).toBeUndefined()
    expect(authorizeConversationKey(conv(tenantA, agentA1, "CA2:1"), { scope: channelScope(tenantA, agentA1, "TA", "CA1"), capabilities: ["conversations:read"] })).toMatchObject({ code: "conversation_scope_denied" })

    const calls: string[] = []
    const fake = { CONVERSATION: fakeConversation(calls) }
    // Legacy unprefixed key with a tenant key is refused before routing.
    const legacy = await callApi("/api/conversations/legacy%3Athread", bearer(readKey.token), fake)
    expect(legacy.status).toBe(403)
    expect(await legacy.json()).toMatchObject({ code: "conversation_key_not_tenant_scoped" })
    // Cross-tenant and cross-agent never reach the DO.
    const crossTenant = await callApi(`/api/conversations/${encodeURIComponent(conv(tenantB, agentB1, "CB1:1"))}`, bearer(readKey.token), fake)
    expect(crossTenant.status).toBe(403)
    expect(await crossTenant.json()).toMatchObject({ code: "conversation_scope_denied" })
    const crossAgent = await callApi(`/api/conversations/${encodeURIComponent(conv(tenantA, agentA2, "CA2:1"))}`, bearer(agentKey.token), fake)
    expect(crossAgent.status).toBe(403)
    expect(calls).toEqual([])

    const readPath = `/api/conversations/${encodeURIComponent(conv(tenantA, agentA1, "CA1:1"))}`
    expect((await callApi(readPath, bearer(readKey.token), fake)).status).toBe(200)
    const submitDenied = await callApi(`${readPath}/messages`, bearer(readKey.token, "POST", { text: "hi" }), fake)
    expect(submitDenied.status).toBe(403)
    expect(await submitDenied.json()).toMatchObject({ code: "insufficient_capability", capability: "conversations:submit" })
    expect((await callApi(`${readPath}/messages`, bearer(submitKey.token, "POST", { text: "hi" }), fake)).status).toBe(200)
    const steerDenied = await callApi(`${readPath}/messages`, bearer(submitKey.token, "POST", { text: "steer", delivery: "steer" }), fake)
    expect(steerDenied.status).toBe(403)
    expect(await steerDenied.json()).toMatchObject({ code: "insufficient_capability", capability: "conversations:control" })
    expect((await callApi(`${readPath}/turns/turn_1/cancel`, bearer(controlKey.token, "POST", {}), fake)).status).toBe(200)
    expect((await callApi(`${readPath}/questions`, bearer(controlKey.token), fake)).status).toBe(403)

    const channelPath = `/api/conversations/${encodeURIComponent(conv(tenantA, agentA1, "CA2:1"))}`
    expect((await callApi(channelPath, bearer(channelKey.token), fake)).status).toBe(403)
    const channelOk = `/api/conversations/${encodeURIComponent(conv(tenantA, agentA1, "CA1:dm"))}`
    expect((await callApi(channelOk, bearer(channelKey.token), fake)).status).toBe(200)
    const operatorOnly = await callApi(`${readPath}/debug`, bearer(readKey.token), fake)
    expect(operatorOnly.status).toBe(403)
    expect(await operatorOnly.json()).toMatchObject({ code: "operator_required" })
    const operatorDebug = await callApi(`${readPath}/debug`, bearer(OPERATOR), fake)
    expect(operatorDebug.status).toBe(200)
  })

  it("guards agent preferences with settings:write and the key agent scope", async () => {
    const readKey = await issue(agentScope(tenantA, agentA1), ["conversations:read"])
    const writeKey = await issue(agentScope(tenantA, agentA1), ["conversations:read", "settings:write"])
    const seen: string[] = []
    const settings = {
      getByName(name: string) {
        return { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : input.href)
          seen.push(name + url.pathname + " " + (init?.method ?? "GET"))
          return Response.json({ version: 1, method: init?.method ?? "GET", body: init?.body ?? null })
        } }
      },
    } as unknown as Env["SETTINGS"]
    const read = await callApi("/api/agent/preferences", bearer(readKey.token), { SETTINGS: settings })
    expect(read.status).toBe(200)
    const denied = await callApi("/api/agent/preferences", bearer(readKey.token, "PUT", { version: 1 }), { SETTINGS: settings })
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({ code: "insufficient_capability", capability: "settings:write" })
    const written = await callApi("/api/agent/preferences", bearer(writeKey.token, "PUT", { version: 1 }), { SETTINGS: settings })
    expect(written.status).toBe(200)
    expect(seen).toEqual([
      `tenant:${tenantA}:agent:${agentA1}/preferences GET`,
      `tenant:${tenantA}:agent:${agentA1}/preferences PUT`,
    ])
  })

  it("requires usage:read and scopes usage to the key agent", async () => {
    const noUsage = await issue(tenantScope(), ["conversations:read"])
    const denied = await callApi("/api/usage", bearer(noUsage.token))
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({ code: "insufficient_capability", capability: "usage:read" })
    const key = await issue(agentScope(tenantA, agentA1), ["usage:read"])
    const seen: string[] = []
    const settings = {
      getByName(name: string) {
        return { fetch: async (input: RequestInfo | URL) => {
          const url = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : input.href)
          seen.push(name + url.pathname)
          if (url.pathname === "/usage/today") return Response.json({ calls: 2 })
          if (url.pathname === "/get") return Response.json({ dailyBudgetUSD: 4 })
          return Response.json({})
        } }
      },
    } as unknown as Env["SETTINGS"]
    const allowed = await callApi("/api/usage", bearer(key.token), { SETTINGS: settings })
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toMatchObject({ calls: 2, budgetUSD: 4 })
    expect(seen).toEqual([`tenant:${tenantA}:agent:${agentA1}/usage/today`, `tenant:${tenantA}:agent:${agentA1}/get`, `tenant:${tenantA}:agent:${agentA1}/usage/exposure`])
    const crossAgent = await callApi("/api/usage?agentID=" + agentA2, bearer(key.token), { SETTINGS: settings })
    expect(crossAgent.status).toBe(403)
  })
})

describe("key management routes", () => {
  const keyPath = (tenant = tenantA, suffix = "") => `/api/tenants/${tenant}/keys${suffix}`

  it("lets the operator create, list, rotate and revoke keys with a one-time secret", async () => {
    const createdResponse = await callApi(keyPath(), bearer(OPERATOR, "POST", {
      name: "operator minted",
      scope: { kind: "agent", agentID: agentA1 },
      capabilities: ["conversations:read", "conversations:submit"],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }))
    expect(createdResponse.status).toBe(201)
    const created = await createdResponse.json() as { apiKey: Record<string, unknown>; token: string }
    expect(created.token).toMatch(/^ska_v1_/)
    expect(created.apiKey).toMatchObject({ tenantID: tenantA, agentID: agentA1, scopeKind: "agent", capabilities: ["conversations:read", "conversations:submit"] })
    expect(JSON.stringify(created.apiKey)).not.toContain(created.token)

    const listed = await callApi(keyPath(), bearer(OPERATOR))
    expect(listed.status).toBe(200)
    const listBody = await listed.json() as { keys: Array<Record<string, unknown>> }
    expect(listBody.keys).toHaveLength(1)
    expect(listBody.keys[0]?.id).toBe(created.apiKey.id)
    expect(JSON.stringify(listBody)).not.toContain(created.token)
    expect(JSON.stringify(listBody)).not.toContain("token_sha256")

    const rotatedResponse = await callApi(keyPath(tenantA, `/${String(created.apiKey.id)}/rotate`), bearer(OPERATOR, "POST", {}))
    expect(rotatedResponse.status).toBe(200)
    const rotated = await rotatedResponse.json() as { apiKey: Record<string, unknown>; token: string }
    expect(rotated.token).not.toBe(created.token)
    expect(rotated.apiKey).toMatchObject({ rotatedFrom: created.apiKey.id, agentID: agentA1 })
    expect((await callApi(`/api/conversations/${encodeURIComponent(conv(tenantA, agentA1, "CA1:1"))}`, bearer(created.token), { CONVERSATION: fakeConversation([]) })).status).toBe(401)
    expect((await callApi(`/api/conversations/${encodeURIComponent(conv(tenantA, agentA1, "CA1:1"))}`, bearer(rotated.token), { CONVERSATION: fakeConversation([]) })).status).toBe(200)

    const revokedResponse = await callApi(keyPath(tenantA, `/${String(rotated.apiKey.id)}/revoke`), bearer(OPERATOR, "POST", {}))
    expect(revokedResponse.status).toBe(200)
    expect(await revokedResponse.json()).toMatchObject({ apiKey: { revokedAt: expect.any(Number), revokedBy: "operator" } })
    expect((await callApi(`/api/conversations/${encodeURIComponent(conv(tenantA, agentA1, "CA1:1"))}`, bearer(rotated.token), { CONVERSATION: fakeConversation([]) })).status).toBe(401)
  })

  it("enforces tenant keys:manage, scope and capability subsets", async () => {
    const manager = await issue(tenantScope(), ["conversations:read", "keys:manage"], "manager")
    const createdResponse = await callApi(keyPath(), bearer(manager.token, "POST", {
      name: "narrow", scope: { kind: "channel", agentID: agentA1, slackTeamID: "TA", channelID: "CA1" },
      capabilities: ["conversations:read"],
    }))
    expect(createdResponse.status).toBe(201)
    const created = await createdResponse.json() as { apiKey: { id: string }; token: string }
    expect(created.apiKey).toMatchObject({ scopeKind: "channel", channelID: "CA1", capabilities: ["conversations:read"] })
    // The creator has keys:manage and read; minting a stronger key is refused.
    const stronger = await callApi(keyPath(), bearer(manager.token, "POST", {
      name: "too strong", scope: { kind: "tenant" }, capabilities: ["conversations:read", "settings:write"],
    }))
    expect(stronger.status).toBe(403)
    expect(await stronger.json()).toMatchObject({ code: "capability_exceeded" })
    // Another tenant is never addressable.
    const crossTenant = await callApi(keyPath(tenantB), bearer(manager.token, "POST", {
      name: "escape", scope: { kind: "tenant" }, capabilities: ["conversations:read"],
    }))
    expect(crossTenant.status).toBe(403)
    // Agent/channel keys cannot manage keys even when they carry keys:manage.
    const agentManager = await issue(agentScope(), ["conversations:read", "keys:manage"], "agent manager")
    const agentManage = await callApi(keyPath(), bearer(agentManager.token))
    expect(agentManage.status).toBe(403)
    expect(await agentManage.json()).toMatchObject({ code: "scope_exceeded" })
    // Missing D1 fails closed.
    const noDb = await callApi(keyPath(), bearer(OPERATOR), { TENANCY: undefined })
    expect(noDb.status).toBe(503)
    // The old API_TOKEN env is not an operator credential here either.
    const oldEnv = await callApi(keyPath(), bearer(OPERATOR, "GET"), { OPERATOR_TOKEN: undefined, API_TOKEN: OPERATOR } as unknown as Partial<Env>)
    expect(oldEnv.status).toBe(401)
  })

  it("revoked creator keys lose key management while the revoked child cannot authenticate", async () => {
    const manager = await issue(tenantScope(), ["conversations:read", "keys:manage"], "manager")
    const created = await callApi(keyPath(), bearer(manager.token, "POST", {
      name: "child", scope: { kind: "tenant" }, capabilities: ["conversations:read"],
    }))
    expect(created.status).toBe(201)
    const child = await created.json() as { apiKey: { id: string }; token: string }
    await callApi(keyPath(tenantA, `/${child.apiKey.id}/revoke`), bearer(manager.token, "POST", {}))
    expect((await callApi(keyPath(), bearer(manager.token))).status).toBe(200)
    expect((await callApi(`/api/conversations/${encodeURIComponent(conv(tenantA, agentA1, "CA1:1"))}`, bearer(child.token), { CONVERSATION: fakeConversation([]) })).status).toBe(401)
    await revokeApiKey(db(), creator(), { tenantID: tenantA, id: manager.apiKey.id })
    expect((await callApi(keyPath(), bearer(manager.token))).status).toBe(401)
  })
})

describe("SSE revalidation on revocation", () => {
  it("closes an open event stream with an auth error after key revocation", async () => {
    const created = await issue(tenantScope(), ["conversations:read"], "sse")
    const key = conv(tenantA, agentA1, "CA1:sse")
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("event: assistant\ndata: {\"type\":\"assistant\",\"text\":\"before\"}\n\n"))
      },
    })
    const conversation = {
      getByName: () => ({ fetch: async () => new Response(stream, { headers: { "content-type": "text/event-stream" } }) }),
    } as unknown as Env["CONVERSATION"]
    const response = await callApi(`/api/conversations/${encodeURIComponent(key)}/events`, { headers: { authorization: `Bearer ${created.token}`, accept: "text/event-stream" } }, { CONVERSATION: conversation })
    expect(response.status).toBe(200)
    const reader = response.body?.getReader()
    if (!reader) throw new Error("missing stream")
    const decoder = new TextDecoder()
    const first = await reader.read()
    expect(decoder.decode(first.value)).toContain("before")
    await revokeApiKey(db(), creator(), { tenantID: tenantA, id: created.apiKey.id })
    let text = ""
    const deadline = Date.now() + 4000
    let pending: Promise<{ done: boolean; value?: Uint8Array }> = reader.read()
    while (Date.now() < deadline) {
      const read = await Promise.race([
        pending.then(result => ({ kind: "read" as const, result })),
        new Promise<{ kind: "timeout" }>(resolve => setTimeout(() => resolve({ kind: "timeout" }), 500)),
      ])
      if (read.kind === "timeout") continue
      const value = read.result.value
      if (value) text += decoder.decode(value)
      if (read.result.done) break
      pending = reader.read()
    }
    expect(text).toContain("api_key_revoked")
    await reader.cancel().catch(() => {})
  })

  it("also closes a stream when its key has been removed via direct DB revocation", async () => {
    const created = await issue(tenantScope(), ["conversations:read"], "sse2")
    const key = conv(tenantA, agentA1, "CA1:sse2")
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controllerRef = controller } })
    const conversation = {
      getByName: () => ({ fetch: async () => new Response(stream, { headers: { "content-type": "text/event-stream" } }) }),
    } as unknown as Env["CONVERSATION"]
    const response = await callApi(`/api/conversations/${encodeURIComponent(key)}/events`, { headers: { authorization: `Bearer ${created.token}`, accept: "text/event-stream" } }, { CONVERSATION: conversation })
    const reader = response.body?.getReader()
    if (!reader) throw new Error("missing stream")
    controllerRef?.enqueue(new TextEncoder().encode(": connected\n\n"))
    await reader.read()
    await d1().prepare("UPDATE api_keys SET revoked_at = ?1, revoked_by = 'operator' WHERE id = ?2")
      .bind(Date.now() + 1, created.apiKey.id).run()
    const decoder = new TextDecoder()
    let text = ""
    const deadline = Date.now() + 4000
    let pending: Promise<{ done: boolean; value?: Uint8Array }> = reader.read()
    while (Date.now() < deadline) {
      const read = await Promise.race([
        pending.then(result => ({ kind: "read" as const, result })),
        new Promise<{ kind: "timeout" }>(resolve => setTimeout(() => resolve({ kind: "timeout" }), 500)),
      ])
      if (read.kind === "timeout") continue
      const value = read.result.value
      if (value) text += decoder.decode(value)
      if (read.result.done) break
      pending = reader.read()
    }
    expect(text).toContain("api_key_revoked")
    await reader.cancel().catch(() => {})
  })
})
