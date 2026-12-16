import { env, runInDurableObject } from "cloudflare:test"
import { beforeEach, describe, expect, it, vi } from "vitest"
// Load the real MCP SDK during collection, outside the per-test deadline.
import "agents/mcp"
import { sha256Hex } from "../src/control-auth"
import { revokeAuthBinding } from "../src/auth-session"
import { agentSettingsName } from "../src/vault"
import {
  A1, AUTH_ORIGIN, B1, CHANNEL_A1, CHANNEL_B1, FULL_CAPABILITIES, TENANT_A,
  bearer, browserEnv, browserLogin, callWorker,
  conversation, conversationPath, conversationSpy, issueKey, keyID, keySecret, matrixDb,
  prepareIsolationMatrix, tenantScope, type BrowserLogin, type ConversationCall,
} from "./helpers/isolation-matrix"

const KEY_A1 = conversation(A1, `${CHANNEL_A1}:work`)
const KEY_B1 = conversation(B1, `${CHANNEL_B1}:work`)

beforeEach(async () => {
  await prepareIsolationMatrix()
})

async function browserCall(login: BrowserLogin, path: string, init: RequestInit = {}) {
  const extra = (init.headers ?? {}) as Record<string, string>
  const headers = await login.headers(extra)
  return callWorker(path, {
    ...init,
    headers: {
      ...headers,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
  }, browserEnv(), AUTH_ORIGIN)
}

async function seedState(key: string, marker: string): Promise<void> {
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
    await state.storage.put("state", { seen: [marker], pending: {}, phase: "idle", sessionID: marker })
  })
}

async function seedBudget(agent: typeof A1, dailyBudgetUSD: number): Promise<void> {
  const response = await env.SETTINGS.getByName(agentSettingsName(agent)).fetch("https://settings/put", {
    method: "POST", body: JSON.stringify({ dailyBudgetUSD }),
  })
  expect(response.ok).toBe(true)
}

async function seedRegistry(keys: string[]): Promise<void> {
  for (const key of keys) {
    const response = await env.SETTINGS.getByName("global").fetch("https://settings/conversations", {
      method: "POST", body: JSON.stringify({ key }),
    })
    expect(response.ok).toBe(true)
  }
}

function mcpRequest(body: unknown, token: string): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  }
}

async function mcpJson(response: Response): Promise<Record<string, unknown>> {
  const raw = await response.text()
  expect(response.status, raw).toBe(200)
  return JSON.parse(raw.split("\n").find(line => line.startsWith("data: "))?.slice(6) ?? raw) as Record<string, unknown>
}

describe("R1-9 operator, browser session and audit isolation", () => {
  it("keeps a browser session bound to tenant A from acting on tenant B and closes access on revocation", async () => {
    await seedState(KEY_A1, "browser-marker-a1")
    await seedState(KEY_B1, "browser-marker-b1")
    await seedBudget(A1, 11)
    await seedBudget(B1, 22)
    await seedRegistry([KEY_A1, KEY_B1])
    const login = await browserLogin(TENANT_A, A1.agentID)
    expect(login.binding).toMatchObject({ tenantID: TENANT_A, agentID: A1.agentID })

    const own = await browserCall(login, conversationPath(KEY_A1))
    expect(own.status).toBe(200)
    expect(await own.text()).toContain("browser-marker-a1")

    const crossGet = await browserCall(login, conversationPath(KEY_B1))
    expect(crossGet.status).toBe(403)
    expect(await crossGet.text()).not.toContain("browser-marker-b1")
    const crossMessage = await browserCall(login, conversationPath(KEY_B1, "messages"), {
      method: "POST", body: JSON.stringify({ text: "cross tenant" }),
    })
    expect(crossMessage.status).toBe(403)
    const crossRepo = await browserCall(login, conversationPath(KEY_B1, "workspace/repository"), {
      method: "PUT",
      body: JSON.stringify({ repository: "https://github.com/example/steal", baseBranch: "main", workingBranch: "task/steal" }),
    })
    expect(crossRepo.status).toBe(403)
    const stateB = await runInDurableObject(env.CONVERSATION.getByName(KEY_B1), async (_instance, state) =>
      state.storage.get<Record<string, unknown>>("state"))
    expect(stateB).toMatchObject({ seen: ["browser-marker-b1"], phase: "idle" })

    const usage = await browserCall(login, "/api/usage?agentID=iso-b1")
    expect(usage.status).toBe(200)
    const usageBody = await usage.json() as Record<string, unknown>
    expect(usageBody).toMatchObject({ budgetUSD: 11 })
    expect(usageBody).not.toMatchObject({ budgetUSD: 22 })
    const preferences = await browserCall(login, "/api/agent/preferences?agentID=iso-b1")
    expect(preferences.status).toBe(200)
    expect(await preferences.json()).toMatchObject({ dailyBudgetUSD: 11 })
    const registry = await browserCall(login, "/api/conversations")
    expect(registry.status).toBe(200)
    expect(await registry.json()).toEqual({ conversations: [{ key: KEY_A1, lastSeenAt: expect.any(Number) }] })

    const crossKeys = await browserCall(login, `/api/tenants/iso-b/keys`)
    expect(crossKeys.status).toBe(403)
    expect(await crossKeys.text()).not.toContain("iso-b")
    const ownKeys = await browserCall(login, `/api/tenants/${TENANT_A}/keys`)
    expect(ownKeys.status).toBe(200)
    expect(await ownKeys.json()).toMatchObject({ keys: expect.any(Array) })
    const adminWithSession = await browserCall(login, "/api/tenants", { method: "POST", body: JSON.stringify({ id: "session-admin", slackTeamID: "TS", name: "No" }) })
    expect(adminWithSession.status).toBe(401)
    const selectCrossAgent = await browserCall(login, "/api/session/agent", {
      method: "POST",
      headers: { "x-aboiteau-session-id": login.sessionID, "x-aboiteau-agent-scope": "initial" },
      body: JSON.stringify({ tenantID: "iso-b", agentID: B1.agentID }),
    })
    expect(selectCrossAgent.status).toBe(403)
    expect(await selectCrossAgent.text()).not.toContain("iso-b")

    // CSRF and origin checks reject state changes before routing.
    const calls: ConversationCall[] = []
    const spy = { CONVERSATION: conversationSpy(calls) }
    const missingCsrf = await callWorker(conversationPath(KEY_A1, "messages"), {
      method: "POST",
      headers: { cookie: login.cookie, origin: AUTH_ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ text: "no csrf" }),
    }, browserEnv({ ...spy }), AUTH_ORIGIN)
    expect(missingCsrf.status).toBe(403)
    expect(calls).toHaveLength(0)
    const wrongCsrf = await callWorker(conversationPath(KEY_A1, "messages"), {
      method: "POST",
      headers: { cookie: login.cookie, origin: AUTH_ORIGIN, "x-csrf-token": "wrong", "content-type": "application/json" },
      body: JSON.stringify({ text: "wrong csrf" }),
    }, browserEnv({ ...spy }), AUTH_ORIGIN)
    expect(wrongCsrf.status).toBe(403)
    expect(calls).toHaveLength(0)
    const wrongTenant = await callWorker(`/api/tenants/iso-b/keys`, {
      headers: { cookie: login.cookie },
    }, browserEnv(), AUTH_ORIGIN)
    expect(wrongTenant.status).toBe(403)
    expect(await wrongTenant.json()).toMatchObject({ error: "session is bound to another tenant" })

    const revoked = await revokeAuthBinding(browserEnv(), A1, login.sessionID)
    expect(revoked?.revokedAt).toEqual(expect.any(Number))
    for (const path of [conversationPath(KEY_A1), "/api/usage", `/api/tenants/${TENANT_A}/keys`]) {
      const response = await browserCall(login, path)
      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ error: "session revoked" })
    }
  })

  it("denies tenant keys operator provisioning, reconciliation, migration and cross-tenant key management", async () => {
    const tenantA = await issueKey(tenantScope(TENANT_A), FULL_CAPABILITIES)
    const tenantBToken = await issueKey(tenantScope("iso-b"), FULL_CAPABILITIES)
    const tenantBKid = keyID(tenantBToken)
    const calls: ConversationCall[] = []
    const spy = { CONVERSATION: conversationSpy(calls) }
    const tenantCountBefore = await matrixDb().prepare("SELECT COUNT(*) AS count FROM tenants").first<{ count: number }>()

    const adminAttempts: Array<[string, RequestInit]> = [
      ["/api/tenants", bearer(tenantA)],
      ["/api/tenants", bearer(tenantA, "POST", { id: "tenant-evil", slackTeamID: "TEVIL", name: "Evil" })],
      ["/api/agents", bearer(tenantA)],
      ["/api/agents", bearer(tenantA, "POST", { id: "agent-evil", tenantID: TENANT_A, name: "Evil" })],
      [`/api/tenants/${TENANT_A}/agents/${A1.agentID}/budget`, bearer(tenantA, "PUT", { dailyBudgetUSD: 999 })],
      [`/api/tenants/${TENANT_A}/secrets`, bearer(tenantA, "POST", { key: "slack.client_secret", value: "marker" })],
      [`/api/tenants/${TENANT_A}/owner/password-reset`, bearer(tenantA, "POST", {})],
      [`/api/tenants/${TENANT_A}/agents/${A1.agentID}/internet`, bearer(tenantA)],
      [`/api/tenants/${TENANT_A}/workspace/members`, bearer(tenantA, "GET")],
      [`/api/tenants/iso-b/agents/${B1.agentID}/budget`, bearer(tenantA)],
    ]
    for (const [path, init] of adminAttempts) {
      const response = await callWorker(path, init, spy)
      expect(response.status).toBe(401)
      expect(await response.text()).not.toContain("marker")
    }
    const tenantCountAfter = await matrixDb().prepare("SELECT COUNT(*) AS count FROM tenants").first<{ count: number }>()
    expect(tenantCountAfter?.count).toBe(tenantCountBefore?.count)
    expect((await callWorker(`/api/tenants/${TENANT_A}/secrets`, bearer("test-token"))).status).toBe(405)

    const operatorRoutes: Array<[string, string, unknown?]> = [
      ["GET", conversationPath(KEY_A1, "debug")],
      ["GET", conversationPath(KEY_A1, "debug/messages")],
      ["GET", conversationPath(KEY_A1, "debug/providers")],
      ["GET", conversationPath(KEY_A1, "recovery")],
      ["GET", conversationPath(KEY_A1, "accounting/cutover")],
      ["POST", conversationPath(KEY_A1, "accounting/reconciliation"), {}],
      ["POST", conversationPath(KEY_A1, "runtime/upgrade"), { expectedPlanID: "a".repeat(64) }],
    ]
    for (const [method, path, body] of operatorRoutes) {
      const response = await callWorker(path, bearer(tenantA, method, body), spy)
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ code: "operator_required" })
    }
    const crossMigration = await callWorker(
      conversationPath(KEY_B1, "workspace-access/migrate"), bearer(tenantA, "POST"), spy,
    )
    expect(crossMigration.status).toBe(403)
    expect(await crossMigration.json()).toMatchObject({ code: "conversation_scope_denied" })
    expect(calls).toHaveLength(0)

    const crossList = await callWorker("/api/tenants/iso-b/keys", bearer(tenantA), spy)
    expect(crossList.status).toBe(403)
    expect(await crossList.json()).toMatchObject({ code: "scope_exceeded" })
    const crossMint = await callWorker("/api/tenants/iso-b/keys", bearer(tenantA, "POST", {
      name: "escape", scope: { kind: "tenant" }, capabilities: ["conversations:read"],
    }), spy)
    expect(crossMint.status).toBe(403)
    const missingId = "f".repeat(24)
    const missing = await callWorker(`/api/tenants/${TENANT_A}/keys/${missingId}`, bearer(tenantA), spy)
    const foreign = await callWorker(`/api/tenants/${TENANT_A}/keys/${tenantBKid}`, bearer(tenantA), spy)
    expect(missing.status).toBe(404)
    expect(foreign.status).toBe(404)
    expect(await foreign.json()).toEqual(await missing.json())

    const ownKeys = await callWorker(`/api/tenants/${TENANT_A}/keys`, bearer(tenantA), spy)
    expect(ownKeys.status).toBe(200)
    const ownText = await ownKeys.text()
    expect(ownText).not.toContain(tenantA)
    expect(ownText).not.toContain(tenantBToken)
    expect(ownText).not.toContain(await sha256Hex(tenantA))
    expect(ownText).not.toContain(await sha256Hex(tenantBToken))

    const manager = await issueKey(tenantScope(TENANT_A), ["conversations:read", "keys:manage"])
    const stronger = await callWorker(`/api/tenants/${TENANT_A}/keys`, bearer(manager, "POST", {
      name: "stronger", scope: { kind: "tenant" }, capabilities: ["conversations:read", "settings:write"],
    }), spy)
    expect(stronger.status).toBe(403)
    expect(await stronger.json()).toMatchObject({ code: "capability_exceeded" })

    // Operator routes still require and accept the operator credential.
    const operatorList = await callWorker("/api/tenants", bearer("test-token"))
    expect(operatorList.status).toBe(200)
  })

  it("does not leak tokens, digests, credentials or cross-tenant content in logs, errors or MCP results", async () => {
    const calls: ConversationCall[] = []
    const spy = {
      CONVERSATION: conversationSpy(calls, call => {
        if (call.path === "/turns/turn_1") {
          return Response.json({
            turn: { id: "turn_1", state: "running" },
            marker: call.key === KEY_A1 ? "mcp-marker-a" : "mcp-marker-b",
          })
        }
        return Response.json({ ok: true, marker: "response-marker" })
      }),
    }
    const tokenA = await issueKey(tenantScope(TENANT_A), ["conversations:read"])
    const tokenB = await issueKey(tenantScope("iso-b"), ["conversations:read"])
    const kidA = keyID(tokenA)
    const secretA = keySecret(tokenA)
    const digestA = await sha256Hex(tokenA)
    const digestB = await sha256Hex(tokenB)
    const vaultMarker = "marker-audit-vault-secret"
    const bMarker = "mcp-marker-b"

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const responses: string[] = []
    let logs = ""
    try {
      const tenantA = await issueKey(tenantScope(TENANT_A), FULL_CAPABILITIES)
      const denied = await callWorker(conversationPath(KEY_B1), bearer(tenantA), spy)
      responses.push(await denied.text())
      expect(denied.status).toBe(403)
      const malformed = await callWorker(conversationPath(KEY_A1), bearer("ska_v1_" + "0".repeat(24) + "_" + secretA), spy)
      responses.push(await malformed.text())
      expect(malformed.status).toBe(401)
      const accepted = await callWorker(conversationPath(KEY_A1), bearer(tokenA), spy)
      responses.push(await accepted.text())
      expect(accepted.status).toBe(200)

      // Operator key lifecycle and admin operations log only bounded audit fields.
      const createdResponse = await callWorker(`/api/tenants/${TENANT_A}/keys`, bearer("test-token", "POST", {
        name: "audit child", scope: { kind: "tenant" }, capabilities: ["conversations:read"],
      }))
      const created = await createdResponse.json() as { apiKey: { id: string }; token: string }
      expect(createdResponse.status).toBe(201)
      const listed = await callWorker(`/api/tenants/${TENANT_A}/keys`, bearer("test-token"))
      const listedText = await listed.text()
      expect(listedText).not.toContain(created.token)
      expect(listedText).not.toContain(await sha256Hex(created.token))
      const rotated = await callWorker(`/api/tenants/${TENANT_A}/keys/${created.apiKey.id}/rotate`, bearer("test-token", "POST", {}))
      expect(rotated.status).toBe(200)
      const revoked = await callWorker(`/api/tenants/${TENANT_A}/keys/${created.apiKey.id}/revoke`, bearer("test-token", "POST", {}))
      expect(revoked.status).toBe(200)
      expect((await callWorker(conversationPath(KEY_A1, "debug"), bearer(tokenA), spy)).status).toBe(403)

      expect((await callWorker(`/api/tenants/${TENANT_A}/secrets`, bearer("test-token", "POST", {
        key: "slack.client_secret", value: vaultMarker,
      }))).status).toBe(200)
      const settings = env.SETTINGS.getByName(agentSettingsName(A1))
      const secretRead = await settings.fetch("https://settings/secrets/get", {
        method: "POST", body: JSON.stringify({ key: "github.token" }),
      })
      expect(await secretRead.text()).not.toContain(vaultMarker)
      const createdTenant = await callWorker("/api/tenants", bearer("test-token", "POST", {
        id: "audit-tenant", slackTeamID: "TAUDIT", name: "Audit",
      }))
      expect(createdTenant.status).toBe(201)
    } finally {
      logs = [...logSpy.mock.calls, ...errorSpy.mock.calls, ...warnSpy.mock.calls]
        .map(args => args.map(value => typeof value === "string" ? value : JSON.stringify(value)).join(" "))
        .join("\n")
      logSpy.mockRestore()
      errorSpy.mockRestore()
      warnSpy.mockRestore()
    }
    expect(logs).toContain("tenancy.admin")
    for (const forbidden of [tokenA, tokenB, secretA, digestA, digestB, vaultMarker, bMarker, "test-token"]) {
      expect(logs).not.toContain(forbidden)
    }
    for (const text of responses) {
      expect(text).not.toContain(tokenA)
      expect(text).not.toContain(secretA)
      expect(text).not.toContain(digestA)
      expect(text).not.toContain(bMarker)
    }

    // MCP tools enforce the same scope, never share caller identity, and leak no credential material.
    const mcpCalls: ConversationCall[] = []
    const mcpSpy = {
      MCP_ENABLED: "1",
      CONVERSATION: conversationSpy(mcpCalls, call => {
        if (call.path === "/turns/turn_1") {
          return Response.json({
            turn: { id: "turn_1", state: "running" },
            marker: call.key === KEY_A1 ? "mcp-marker-a" : "mcp-marker-b",
          })
        }
        return Response.json({ ok: true })
      }),
    }
    const mcp = (body: unknown, token: string) => callWorker("/mcp", mcpRequest(body, token), mcpSpy)
    const statusCall = (token: string, key: string) => mcp({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "status", arguments: { conversation: key, turn: "turn_1" } },
    }, token)

    const [aResponse, bResponse] = await Promise.all([
      statusCall(tokenA, KEY_A1),
      statusCall(tokenB, KEY_B1),
    ])
    const [aResult, bResult] = await Promise.all([mcpJson(aResponse), mcpJson(bResponse)])
    expect(JSON.stringify(aResult)).toContain("mcp-marker-a")
    expect(JSON.stringify(aResult)).not.toContain("mcp-marker-b")
    expect(JSON.stringify(aResult)).not.toContain(tokenA)
    expect(JSON.stringify(aResult)).not.toContain(digestA)
    expect(JSON.stringify(bResult)).toContain("mcp-marker-b")
    expect(JSON.stringify(bResult)).not.toContain(tokenB)
    expect(JSON.stringify(bResult)).not.toContain(digestB)

    const mcpCallsBefore = mcpCalls.length
    const crossResponse = await statusCall(tokenA, KEY_B1)
    const cross = await mcpJson(crossResponse)
    const crossText = JSON.stringify(cross)
    expect(crossText).toContain("conversation_scope_denied")
    expect(crossText).not.toContain("mcp-marker-b")
    expect(crossText).not.toContain(tokenA)
    expect(crossText).not.toContain(digestA)
    expect(mcpCalls).toHaveLength(mcpCallsBefore)

    const legacy = await mcpJson(await statusCall(tokenA, "CISOA1:legacy"))
    expect(JSON.stringify(legacy)).toContain("conversation_key_not_tenant_scoped")
    const operatorMcp = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, "test-token")
    expect(operatorMcp.status).toBe(403)
    const operatorBody = await operatorMcp.text()
    expect(operatorBody).toContain("operator_token_not_allowed")
    expect(operatorBody).not.toContain("test-token")

    const listedTools = await mcpJson(await mcp({
      jsonrpc: "2.0", id: 2, method: "tools/list", params: {},
    }, tokenA))
    expect(JSON.stringify(listedTools)).not.toContain(tokenA)
    expect(JSON.stringify(listedTools)).not.toContain(digestA)
    expect(JSON.stringify(listedTools)).not.toContain(vaultMarker)

    expect((await callWorker(`/api/tenants/${TENANT_A}/keys/${kidA}/revoke`, bearer("test-token", "POST", {}))).status).toBe(200)
    const beforeRevokedCall = mcpCalls.length
    const revokedMcp = await statusCall(tokenA, KEY_A1)
    expect(revokedMcp.status).toBe(401)
    expect(await revokedMcp.json()).toMatchObject({ code: "revoked" })
    expect(mcpCalls).toHaveLength(beforeRevokedCall)
    expect((await callWorker(conversationPath(KEY_A1), bearer(tokenA), spy)).status).toBe(401)
  })
})
