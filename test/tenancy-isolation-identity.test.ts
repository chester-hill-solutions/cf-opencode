import { beforeEach, describe, expect, it } from "vitest"
import type { Env } from "../src/env"
import {
  A1, A2, B1, B2, CHANNEL_A1, CHANNEL_A2, CHANNEL_B1, FULL_CAPABILITIES, TENANT_A, TENANT_B,
  TEAM_A, agentScope, bearer, browserEnv, browserLogin, callWorker, channelScope, conversation,
  conversationPath, conversationSpy, failingD1, faultyTenancy, issueKey, keyID, keySecret, matrixDb,
  matrixEnv, prepareIsolationMatrix, tenantScope, type ConversationCall,
} from "./helpers/isolation-matrix"
import { channelOwnsConversation } from "../src/workspace-access-ingress"
import { resolveAgentForChannel, resolveChannelAgent } from "../src/tenancy"
import { generateApiKeyToken } from "../src/api-keys"

const KEY_A1 = conversation(A1, `${CHANNEL_A1}:thread-1`)
const KEY_A2 = conversation(A2, `${CHANNEL_A2}:thread-2`)
const KEY_B1 = conversation(B1, `${CHANNEL_B1}:thread-1`)

beforeEach(async () => {
  await prepareIsolationMatrix()
})

async function expectDenied(
  ...[calls, path, init, expected, overrides = {}]: [
    ConversationCall[],
    string,
    RequestInit,
    { status: number; code?: string },
    Partial<Env>?,
  ]
): Promise<Response> {
  const before = calls.length
  const response = await callWorker(path, init, overrides)
  expect(response.status).toBe(expected.status)
  const body = await response.json().catch(() => ({})) as { code?: string; error?: string }
  if (expected.code) expect(body.code).toBe(expected.code)
  expect(calls).toHaveLength(before)
  return response
}

describe("R1-9 identity and resolver matrix", () => {
  it("resolves only live, live-team channel bindings and fails closed on unbound, stale, deleted, invalid or unavailable state", async () => {
    expect(await resolveChannelAgent(matrixEnv(), TEAM_A, CHANNEL_A1)).toEqual({ state: "resolved", agent: A1 })
    expect(await resolveChannelAgent(matrixEnv(), TEAM_A, CHANNEL_A2)).toEqual({ state: "resolved", agent: A2 })
    expect(await resolveChannelAgent(matrixEnv(), "TISOB", CHANNEL_B1)).toEqual({ state: "resolved", agent: B1 })
    expect(await resolveChannelAgent(matrixEnv(), TEAM_A, "CUNKNOWN")).toEqual({ state: "unbound" })
    expect(await resolveChannelAgent(matrixEnv(), "TUNKNOWN", CHANNEL_A1)).toEqual({ state: "unbound" })
    expect(await resolveChannelAgent(matrixEnv(), undefined, CHANNEL_A1)).toEqual({ state: "unbound" })
    expect(await resolveChannelAgent(matrixEnv(), TEAM_A, undefined)).toEqual({ state: "unbound" })

    await matrixDb().prepare("UPDATE tenants SET slack_team_id = 'TSTALE' WHERE id = ?1").bind(TENANT_A).run()
    expect(await resolveChannelAgent(matrixEnv(), TEAM_A, CHANNEL_A1)).toMatchObject({ state: "invalid" })

    await matrixDb().prepare("DELETE FROM channel_bindings WHERE slack_team_id = ?1 AND channel_id = ?2")
      .bind(TEAM_A, CHANNEL_A2).run()
    expect(await resolveChannelAgent(matrixEnv(), TEAM_A, CHANNEL_A2)).toEqual({ state: "unbound" })

    const bad = matrixDb()
    await bad.prepare("INSERT INTO tenants (id, slack_team_id, name, created_at, owner_user_id) VALUES ('Bad/../x', 'TBAD', 'Bad', 1, NULL)").bind().run()
    await bad.prepare("INSERT INTO agents (id, tenant_id, name, created_at) VALUES ('bad-agent', 'Bad/../x', 'Bad', 1)").bind().run()
    await bad.prepare("INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at) VALUES ('TBAD', 'CBAD', 'bad-agent', 1)").bind().run()
    expect(await resolveChannelAgent(matrixEnv(), "TBAD", "CBAD")).toMatchObject({ state: "invalid" })

    expect(await resolveChannelAgent({}, TEAM_A, CHANNEL_A1)).toMatchObject({ state: "unavailable" })
    await expect(resolveAgentForChannel({}, TEAM_A, CHANNEL_A1)).rejects.toThrow(/TENANCY/)
    const broken = { TENANCY: faultyTenancy(sql => sql.includes("channel_bindings")) }
    expect(await resolveChannelAgent(broken, TEAM_A, CHANNEL_A1)).toMatchObject({ state: "unavailable" })
    await expect(resolveAgentForChannel(broken, TEAM_A, CHANNEL_A1)).rejects.toThrow(/D1 timeout/)
    expect(await channelOwnsConversation(broken, TEAM_A, CHANNEL_A1, KEY_A1)).toBe(false)
  })

  it("rejects absent, malformed, unknown, tampered, revoked, expired, operator and legacy bearer credentials", async () => {
    const calls: ConversationCall[] = []
    const spy = { CONVERSATION: conversationSpy(calls) }
    const path = conversationPath(KEY_A1)
    const readKey = await issueKey(tenantScope(TENANT_A), ["conversations:read"])
    const secondKey = await issueKey(tenantScope(TENANT_A), ["conversations:read"])

    const missing = await callWorker(path, {}, spy)
    expect(missing.status).toBe(401)
    await expectDenied(calls, path, { headers: { authorization: "Bearer " } }, { status: 401 })

    for (const token of [
      "not-a-token", "ska_v1_short", "ska_v2_" + "a".repeat(24) + "_" + "b".repeat(43),
      "ska_v1_" + "0".repeat(24) + "_" + "short",
    ]) {
      await expectDenied(calls, path, bearer(token), { status: 401, code: "invalid_api_key" })
    }

    const unknownMaterial = await generateApiKeyToken()
    await expectDenied(calls, path, bearer(unknownMaterial.token), { status: 401, code: "unknown" })

    const mismatch = `ska_v1_${keyID(readKey)}_${keySecret(secondKey)}`
    await expectDenied(calls, path, bearer(mismatch), { status: 401, code: "mismatch" })

    const revoked = await issueKey(tenantScope(TENANT_A), ["conversations:read"])
    await matrixDb().prepare(
      "UPDATE api_keys SET revoked_at = ?1, revoked_by = 'operator' WHERE id = ?2",
    ).bind(Date.now() + 60_000, keyID(revoked)).run()
    await expectDenied(calls, path, bearer(revoked), { status: 401, code: "revoked" })

    const expired = await issueKey(tenantScope(TENANT_A), ["conversations:read"])
    const now = Date.now()
    await matrixDb().prepare(
      "UPDATE api_keys SET created_at = ?1, expires_at = ?2 WHERE id = ?3",
    ).bind(now - 10_000, now - 5_000, keyID(expired)).run()
    await expectDenied(calls, path, bearer(expired), { status: 401, code: "expired" })

    await expectDenied(calls, path, bearer("test-token"), { status: 403, code: "operator_token_not_allowed" })
    await expectDenied(calls, conversationPath("CISOA1:legacy"), bearer("test-token"), { status: 403, code: "operator_token_not_allowed" })
    await expectDenied(calls, conversationPath("CISOA1:legacy", "messages"), bearer("test-token", "POST", { text: "hi" }), { status: 403, code: "operator_token_not_allowed" })
    await expectDenied(calls, path, bearer("legacy-api-token"), {
      status: 401, code: "invalid_api_key",
    }, { OPERATOR_TOKEN: undefined, API_TOKEN: "legacy-api-token" } as unknown as Partial<Env>)

    const accepted = await callWorker(path, bearer(readKey), spy)
    expect(accepted.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ key: KEY_A1, path: "/state" })
  })

  it("enforces namespace, tenant, agent, channel and capability scope for all three key kinds", async () => {
    const calls: ConversationCall[] = []
    const spy = { CONVERSATION: conversationSpy(calls) }
    const tenantRead = await issueKey(tenantScope(TENANT_A), ["conversations:read"])
    const tenantAll = await issueKey(tenantScope(TENANT_A), FULL_CAPABILITIES)
    const agentAll = await issueKey(agentScope(A1), FULL_CAPABILITIES)
    const agentRead = await issueKey(agentScope(A1), ["conversations:read"])
    const channelRead = await issueKey(channelScope(A1, TEAM_A, CHANNEL_A1), ["conversations:read"])
    const channelAll = await issueKey(channelScope(A1, TEAM_A, CHANNEL_A1), FULL_CAPABILITIES)
    const submitKey = await issueKey(tenantScope(TENANT_A), ["conversations:submit"])
    const controlKey = await issueKey(tenantScope(TENANT_A), ["conversations:control"])

    await expectDenied(calls, conversationPath("CISOA1:legacy"), bearer(tenantAll),
      { status: 403, code: "conversation_key_not_tenant_scoped" }, spy)
    await expectDenied(calls, conversationPath(KEY_B1), bearer(tenantAll),
      { status: 403, code: "conversation_scope_denied" }, spy)
    await expectDenied(calls, conversationPath(conversation(B2, "CISOB2:missing")), bearer(tenantAll),
      { status: 403, code: "conversation_scope_denied" }, spy)
    await expectDenied(calls, conversationPath(KEY_A2), bearer(agentAll),
      { status: 403, code: "conversation_scope_denied" }, spy)
    await expectDenied(calls, conversationPath(KEY_A2), bearer(agentRead),
      { status: 403, code: "conversation_scope_denied" }, spy)

    const crossTenantChannel = conversation(A1, `${CHANNEL_A2}:thread`)
    await expectDenied(calls, conversationPath(crossTenantChannel), bearer(channelAll),
      { status: 403, code: "conversation_scope_denied" }, spy)

    const readPath = conversationPath(KEY_A1)
    expect((await callWorker(readPath, bearer(tenantRead), spy)).status).toBe(200)
    expect((await callWorker(readPath, bearer(agentRead), spy)).status).toBe(200)
    expect((await callWorker(readPath, bearer(channelRead), spy)).status).toBe(200)
    expect((await callWorker(conversationPath(conversation(A1, `${CHANNEL_A1}:dm`)), bearer(channelRead), spy)).status).toBe(200)
    expect(calls.map(call => call.key)).toEqual([
      KEY_A1, KEY_A1, KEY_A1, conversation(A1, `${CHANNEL_A1}:dm`),
    ])

    await expectDenied(calls, `${readPath}/messages`, bearer(tenantRead, "POST", { text: "hi" }),
      { status: 403, code: "insufficient_capability" }, spy)
    await expectDenied(calls, `${readPath}/messages`, bearer(tenantRead, "POST", { text: "steer", delivery: "steer" }),
      { status: 403, code: "insufficient_capability" }, spy)
    await expectDenied(calls, `${readPath}/turns/turn_1/cancel`, bearer(tenantRead, "POST", {}),
      { status: 403, code: "insufficient_capability" }, spy)
    await expectDenied(calls, `${readPath}/questions/q1`, bearer(tenantRead, "POST", { decision: "once" }),
      { status: 403, code: "insufficient_capability" }, spy)

    expect((await callWorker(`${readPath}/messages`, bearer(submitKey, "POST", { text: "queued" }), spy)).status).toBe(200)
    await expectDenied(calls, `${readPath}/messages`, bearer(submitKey, "POST", { text: "steer", delivery: "steer" }),
      { status: 403, code: "insufficient_capability" }, spy)
    await expectDenied(calls, readPath, bearer(submitKey), { status: 403, code: "insufficient_capability" }, spy)

    expect((await callWorker(`${readPath}/messages`, bearer(controlKey, "POST", { text: "steer", delivery: "steer" }), spy)).status).toBe(200)
    expect((await callWorker(`${readPath}/turns/turn_1/cancel`, bearer(controlKey, "POST", {}), spy)).status).toBe(200)
    expect((await callWorker(`${readPath}/questions/q1`, bearer(controlKey, "POST", { decision: "once" }), spy)).status).toBe(200)
    await expectDenied(calls, readPath, bearer(controlKey), { status: 403, code: "insufficient_capability" }, spy)

    await expectDenied(calls, "/api/conversations", bearer(submitKey), { status: 403, code: "insufficient_capability" }, spy)
    expect((await callWorker("/api/conversations", bearer(tenantAll), spy)).status).toBe(200)
    await expectDenied(calls, "/api/usage", bearer(tenantRead), { status: 403, code: "insufficient_capability" }, spy)
  })

  it("invalidates agent and channel keys when the agent, binding or Slack team ownership disappears", async () => {
    const calls: ConversationCall[] = []
    const spy = { CONVERSATION: conversationSpy(calls) }
    const agentKey = await issueKey(agentScope(A1), ["conversations:read"])
    const channelKey = await issueKey(channelScope(A1, TEAM_A, CHANNEL_A1), ["conversations:read"])
    const tenantKey = await issueKey(tenantScope(TENANT_A), ["conversations:read"])
    const path = conversationPath(KEY_A1)

    await matrixDb().prepare("DELETE FROM channel_bindings WHERE slack_team_id = ?1 AND channel_id = ?2")
      .bind(TEAM_A, CHANNEL_A1).run()
    await expectDenied(calls, path, bearer(channelKey), { status: 401, code: "ownership_unavailable" }, spy)
    expect((await callWorker(path, bearer(agentKey), spy)).status).toBe(200)

    await matrixDb().prepare("INSERT INTO channel_bindings (slack_team_id, channel_id, agent_id, created_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(TEAM_A, CHANNEL_A1, A1.agentID, Date.now()).run()
    await matrixDb().prepare("UPDATE tenants SET slack_team_id = 'TSTALE' WHERE id = ?1").bind(TENANT_A).run()
    await expectDenied(calls, path, bearer(channelKey), { status: 401, code: "ownership_unavailable" }, spy)
    expect((await callWorker(path, bearer(tenantKey), spy)).status).toBe(200)

    await matrixDb().prepare("DELETE FROM agents WHERE id = ?1").bind(A1.agentID).run()
    const deletedAgent = await callWorker(path, bearer(agentKey), spy)
    expect(deletedAgent.status).toBe(401)
    expect(await deletedAgent.json()).toMatchObject({ code: "unknown" })
    expect(calls).toHaveLength(2)
  })

  it("fails closed with typed 503s when TENANCY is missing or D1 errors/timeouts during auth, scope, Slack or browser checks", async () => {
    const calls: ConversationCall[] = []
    const spy = { CONVERSATION: conversationSpy(calls) }
    const key = await issueKey(tenantScope(TENANT_A), ["conversations:read", "usage:read", "settings:write"])
    const path = conversationPath(KEY_A1)

    const missing = await callWorker(path, bearer(key), { ...spy, TENANCY: undefined })
    expect(missing.status).toBe(503)
    expect(await missing.json()).toMatchObject({ code: "api_keys_unavailable" })
    expect(calls).toHaveLength(0)

    const keysMissing = await callWorker(`/api/tenants/${TENANT_A}/keys`, bearer("test-token"), { TENANCY: undefined })
    expect(keysMissing.status).toBe(503)
    expect(await keysMissing.json()).toMatchObject({ code: "api_keys_unavailable" })

    for (const db of [faultyTenancy(), { ...faultyTenancy(), batch: undefined } as unknown as D1Database]) {
      const failed = await callWorker(path, bearer(key), { ...spy, TENANCY: db } as Partial<Env>)
      expect(failed.status).toBe(503)
      expect(await failed.json()).toMatchObject({ code: "api_keys_unavailable" })
      expect(calls).toHaveLength(0)
    }

    const keysFailed = await callWorker(`/api/tenants/${TENANT_A}/keys`, bearer("test-token"), { ...spy, TENANCY: faultyTenancy() as unknown as D1Database })
    expect(keysFailed.status).toBe(503)
    expect(await keysFailed.json()).toMatchObject({ code: "api_keys_unavailable" })

    const scopeFailure = { ...spy, TENANCY: faultyTenancy(sql => sql.includes("FROM agents")) as unknown as D1Database }
    const usage = await callWorker("/api/usage", bearer(key), scopeFailure)
    expect(usage.status).toBe(503)
    expect(await usage.json()).toMatchObject({ code: "tenancy_unavailable" })
    const preferences = await callWorker("/api/agent/preferences", bearer(key), scopeFailure)
    expect(preferences.status).toBe(503)
    expect(await preferences.json()).toMatchObject({ code: "tenancy_unavailable" })
    expect(calls).toHaveLength(0)

    const slackUnavailable = await resolveChannelAgent(
      { TENANCY: faultyTenancy(sql => sql.includes("channel_bindings")) },
      TEAM_A, CHANNEL_A1,
    )
    expect(slackUnavailable).toMatchObject({ state: "unavailable" })
    expect(await channelOwnsConversation(
      { TENANCY: faultyTenancy(sql => sql.includes("channel_bindings")) },
      TEAM_A, CHANNEL_A1, KEY_A1,
    )).toBe(false)

    const login = await browserLogin(TENANT_A, A1.agentID)
    const headers = await login.headers()
    const sessionReadFailed = await callWorker(path, { headers }, {
      ...spy, ...browserEnv({ TENANCY: failingD1() }),
    }, "https://app.test")
    expect(sessionReadFailed.status).toBe(503)
    expect(await sessionReadFailed.json()).toMatchObject({ error: "session store is unavailable" })
    expect(calls).toHaveLength(0)

    const bindingFailed = await callWorker(path, { headers }, {
      ...spy,
      ...browserEnv({ TENANCY: faultyTenancy(sql => sql.includes("owner_user_id")) as unknown as D1Database }),
    }, "https://app.test")
    expect(bindingFailed.status).toBe(503)
    expect(await bindingFailed.json()).toMatchObject({ error: "session binding is unavailable" })
    expect(calls).toHaveLength(0)

    const wrongOrigin = await callWorker("/api/session/agent", {
      method: "POST", headers: { ...headers, origin: "https://evil.test" },
      body: JSON.stringify({ tenantID: TENANT_A, agentID: A1.agentID }),
    }, browserEnv(), "https://app.test")
    expect(wrongOrigin.status).toBe(403)
    const wrongCsrf = await callWorker("/api/session/agent", {
      method: "POST", headers: { ...headers, "x-csrf-token": "wrong" },
      body: JSON.stringify({ tenantID: TENANT_A, agentID: A1.agentID }),
    }, browserEnv(), "https://app.test")
    expect(wrongCsrf.status).toBe(403)
    const noSecret = await callWorker("/api/session/agent", {
      method: "POST", headers,
      body: JSON.stringify({ tenantID: TENANT_A, agentID: A1.agentID }),
    }, browserEnv({ BETTER_AUTH_SECRET: undefined }), "https://app.test")
    expect(noSecret.status).toBe(503)
    expect(await noSecret.json()).toMatchObject({ error: "auth is not configured" })

    expect(tenantScope(TENANT_A).tenantID).not.toBe(TENANT_B)
  })
})
