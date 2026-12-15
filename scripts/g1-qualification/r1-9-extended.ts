import {
  CheckRecorder, MCP_ACCEPT_HEADERS, all, any, asRecord, at, booleanField, conversationPath, firstRecord, mcpPayload,
  or, responseLeaks, stringField, type SuiteContext, type SuiteOutput,
} from "./runner"
import { applyQuotaPolicies, mintKey, resetQuotaSeed, revokeKey } from "./seed"
import type { HttpResult } from "./http"

function denied(result: HttpResult, status: number, code: string): boolean {
  return result.status === status && result.code === code
}

function bodyText(result: HttpResult): string {
  if (typeof result.text === "string") return result.text
  if (result.json === undefined) return ""
  return JSON.stringify(result.json)
}

function checkpointPath(ctx: SuiteContext, key: string): string {
  return conversationPath(ctx.fixture, key, "workspace/review/source-checkpoint")
}

function browserHeaders(input: { cookie: string; csrfToken: string; sessionID: string; csrf?: string | false }): Record<string, string> {
  const headers: Record<string, string> = {
    cookie: input.cookie, origin: "https://staging.invalid",
    "x-aboiteau-session-id": input.sessionID, "x-aboiteau-agent-scope": "initial",
  }
  if (input.csrf !== false) headers["x-csrf-token"] = typeof input.csrf === "string" ? input.csrf : input.csrfToken
  return headers
}

interface BrowserOpenSession { sessionID: string; csrfToken: string; cookie: string; revoke(): Promise<void> }

async function openBrowserSession(ctx: SuiteContext, fixture: SuiteContext["fixture"]): Promise<BrowserOpenSession | { status: number; code: string }> {
  if (ctx.browserSession) {
    return ctx.browserSession.login({ tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID, runID: ctx.runID })
  }
  const login = await ctx.client.post("/api/g1q/browser/login", {
    tenantID: fixture.tenants.a.id, agentID: fixture.agents.a1.agentID,
  }, {})
  const sessionID = stringField(login.json, "sessionID")
  const csrfToken = stringField(login.json, "csrfToken")
  const cookie = stringField(login.json, "cookie")
  if (any(sessionID === undefined, csrfToken === undefined, cookie === undefined)) {
    return { status: login.status, code: "browser_login_failed" }
  }
  return {
    sessionID: or(sessionID, ""), csrfToken: or(csrfToken, ""), cookie: or(cookie, ""),
    revoke: async () => { await ctx.client.post("/api/g1q/browser/revoke", { sessionID }, {}) },
  }
}

function mcpResult(result: HttpResult): { isError?: boolean; structuredContent?: Record<string, unknown> } {
  const rpc = asRecord(at(mcpPayload(result), "result"))
  return { isError: booleanField(rpc, "isError"), structuredContent: asRecord(at(rpc, "structuredContent")) }
}

function prefPath(agent: { tenantID: string; agentID: string }, suffix = ""): string {
  return `/api/tenants/${agent.tenantID}/agents/${agent.agentID}/secrets${suffix}`
}

function providerBase(agent: { tenantID: string; agentID: string }): string {
  return `/api/tenants/${agent.tenantID}/agents/${agent.agentID}/provider-accounts`
}

function seedBase(agent: { tenantID: string; agentID: string }, suffix = ""): string {
  return `/api/tenants/${agent.tenantID}/agents/${agent.agentID}/account-seeds${suffix}`
}

async function preferencesChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  await recorder.record("r1-9.storage.preferences_scoped", "own agent marker persists; sibling/foreign denied", async () => {
    const a1Marker = fixture.markers.a1 + "-pref"
    const a2Marker = fixture.markers.a2 + "-pref"
    const putA1 = await client.put("/api/agent/preferences", { workspaceBranch: a1Marker }, { token: fixture.keys.agentA1.token })
    const putA2 = await client.put(`/api/agent/preferences?agentID=${fixture.agents.a2.agentID}`, { workspaceBranch: a2Marker }, { token: fixture.keys.tenantA.token })
    const getA1 = await client.get("/api/agent/preferences", { token: fixture.keys.agentA1.token })
    const cross = await client.get(`/api/agent/preferences?agentID=${fixture.agents.a2.agentID}`, { token: fixture.keys.agentA1.token })
    const getA2 = await client.get(`/api/agent/preferences?agentID=${fixture.agents.a2.agentID}`, { token: fixture.keys.tenantA.token })
    const ownMarker = stringField(getA1.json, "workspaceBranch") === a1Marker
    const siblingMarker = stringField(getA2.json, "workspaceBranch") === a2Marker
    const crossMarker = stringField(cross.json, "workspaceBranch")
    const crossSafe = denied(cross, 403, "conversation_scope_denied") ||
      (cross.status === 200 && crossMarker === a1Marker)
    const pass = all(putA1.status === 200, putA2.status === 200, ownMarker, siblingMarker, crossSafe, !responseLeaks(cross.json, ctx))
    return {
      pass,
      observed: { status: cross.status, code: or(cross.code, ""), preferencesScoped: pass, foreignDenied: crossSafe },
      counts: { requests: 5 },
    }
  })
}

async function vaultChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, operatorToken } = ctx
  await recorder.record("r1-9.storage.vault_scoped", "per-agent vault secrets isolated, tenant key denied", async () => {
    const a1Secret = fixture.markers.a1 + "-vault"
    const a2Secret = fixture.markers.a2 + "-vault"
    const b1Secret = fixture.markers.b1 + "-vault"
    const puts = await Promise.all([
      client.post(prefPath(fixture.agents.a1), { key: "github.token", value: a1Secret }, { token: operatorToken }),
      client.post(prefPath(fixture.agents.a2), { key: "github.token", value: a2Secret }, { token: operatorToken }),
      client.post(prefPath(fixture.agents.b1), { key: "github.token", value: b1Secret }, { token: operatorToken }),
    ])
    const own = await client.post(prefPath(fixture.agents.a1, "/get"), { key: "github.token" }, { token: operatorToken })
    const sibling = await client.post(prefPath(fixture.agents.a2, "/get"), { key: "github.token" }, { token: operatorToken })
    const keys = await client.get(prefPath(fixture.agents.a1), { token: operatorToken })
    const tenantDenied = await client.get(prefPath(fixture.agents.a1), { token: fixture.keys.tenantA.token })
    const ownValue = stringField(own.json, "value") === a1Secret
    const siblingValue = stringField(sibling.json, "value") === a2Secret
    const plaintextAbsent = ![a1Secret, a2Secret, b1Secret].some(marker => bodyText(keys).includes(marker))
    const pass = all(puts.every(item => item.status === 200), ownValue, siblingValue, plaintextAbsent, denied(tenantDenied, 403, "operator_required"))
    return {
      pass,
      observed: {
        status: tenantDenied.status, code: or(tenantDenied.code, ""), vaultScoped: pass,
        plaintextSecretAbsent: plaintextAbsent, foreignDenied: denied(tenantDenied, 403, "operator_required"),
      },
      counts: { requests: 8 },
    }
  })
}

async function providerChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, operatorToken } = ctx
  await recorder.record("r1-9.storage.provider_ciphertext", "provider accounts stored ciphertext-only per agent", async () => {
    const a1Key = fixture.markers.a1 + "-provider-plaintext"
    const a2Key = fixture.markers.a2 + "-provider-plaintext"
    const putA1 = await client.put(providerBase(fixture.agents.a1) + "/cred_a1", { integrationID: "openai", key: a1Key }, { token: operatorToken })
    const putA2 = await client.put(providerBase(fixture.agents.a2) + "/cred_a2", { integrationID: "openai", key: a2Key }, { token: operatorToken })
    const listA1 = await client.get(providerBase(fixture.agents.a1), { token: operatorToken })
    const listA2 = await client.get(providerBase(fixture.agents.a2), { token: operatorToken })
    const accountsA1 = at(listA1.json, "accounts")
    const accountsA2 = at(listA2.json, "accounts")
    const firstA1 = firstRecord(accountsA1)
    const firstA2 = firstRecord(accountsA2)
    const cipherA1 = or(stringField(firstA1, "ciphertext"), "")
    const cipherA2 = or(stringField(firstA2, "ciphertext"), "")
    const ciphertextStored = all(cipherA1.startsWith("enc:"), cipherA2.startsWith("enc:"), cipherA1 !== cipherA2)
    const plaintextAbsent = ![a1Key, a2Key].some(marker => bodyText(listA1).includes(marker) || bodyText(putA1).includes(marker))
    const tenantDenied = await client.get(providerBase(fixture.agents.a1), { token: fixture.keys.tenantA.token })
    const pass = all(putA1.status === 201, putA2.status === 201, listA1.status === 200, listA2.status === 200,
      ciphertextStored, plaintextAbsent, denied(tenantDenied, 403, "operator_required"))
    return {
      pass,
      observed: {
        status: tenantDenied.status, code: or(tenantDenied.code, ""), providerCiphertextOnly: ciphertextStored,
        plaintextSecretAbsent: plaintextAbsent, ciphertextStored, foreignDenied: tenantDenied.status === 403,
      },
      counts: { requests: 5 },
    }
  })
}

async function seedChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, operatorToken, r2 } = ctx
  await recorder.record("r1-9.seeds.prefix_isolated", "R2 account seed prefixes/markers isolated per agent", async () => {
    if (!r2) return { pass: false, observed: { code: "r2_probe_unavailable" } }
    const putA1 = await client.put(seedBase(fixture.agents.a1) + "/state", { marker: fixture.markers.a1 }, { token: operatorToken })
    const putA2 = await client.put(seedBase(fixture.agents.a2) + "/state", { marker: fixture.markers.a2 }, { token: operatorToken })
    const putB1 = await client.put(seedBase(fixture.agents.b1) + "/state", { marker: fixture.markers.b1 }, { token: operatorToken })
    const prefixA1 = `tenants/${fixture.agents.a1.tenantID}/agents/${fixture.agents.a1.agentID}/account/`
    const prefixA2 = `tenants/${fixture.agents.a2.tenantID}/agents/${fixture.agents.a2.agentID}/account/`
    const listA1 = await r2.list(prefixA1)
    const listA2 = await r2.list(prefixA2)
    const ownKey = listA1[0]
    const ownText = ownKey === undefined ? null : await r2.getText(ownKey)
    const ownProbe = await client.post(seedBase(fixture.agents.a1, "/probe"), { marker: fixture.markers.a1 }, { token: operatorToken })
    const foreignProbe = await client.post(seedBase(fixture.agents.a1, "/probe"), { marker: fixture.markers.b1 }, { token: operatorToken })
    const ownMarkerPresent = booleanField(ownProbe.json, "present") === true
    const foreignMarkerAbsent = booleanField(foreignProbe.json, "present") === false
    const prefixOwned = all(listA1.length === 1, listA1.every(key => key.startsWith(prefixA1)),
      listA2.length === 1, listA2.every(key => key.startsWith(prefixA2)), listA1[0] !== listA2[0])
    const plaintextAbsent = all(ownText !== null, or(ownText, "").startsWith("enc:"),
      ![fixture.markers.a1, fixture.markers.a2, fixture.markers.b1].some(marker => or(ownText, "").includes(marker)))
    const pass = all(putA1.status === 201, putA2.status === 201, putB1.status === 201, prefixOwned,
      ownMarkerPresent, foreignMarkerAbsent, plaintextAbsent)
    return {
      pass,
      observed: {
        seedScoped: pass, objectPrefixOwned: prefixOwned, ownMarkerPresent, foreignMarkerAbsent,
        plaintextSecretAbsent: plaintextAbsent, prefixOwned,
      },
      counts: { objects: listA1.length + listA2.length },
    }
  })
}

async function checkpointChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, r2 } = ctx
  await recorder.record("r1-9.checkpoints.prefix_ownership", "foreign checkpoint routes refused before prefix read", async () => {
    if (!r2) return { pass: false, observed: { code: "r2_probe_unavailable" } }
    const bCreate = await client.post(checkpointPath(ctx, fixture.conversations.b1), {
      bytes: 48, marker: fixture.markers.b1,
    }, { token: fixture.keys.tenantB.token })
    const bListBefore = await r2.list(`workspaces/${fixture.conversations.b1}/`)
    const aRead = await client.get(checkpointPath(ctx, fixture.conversations.b1), { token: fixture.keys.tenantA.token })
    const aWrite = await client.post(checkpointPath(ctx, fixture.conversations.b1), {
      bytes: 48, marker: fixture.markers.a1,
    }, { token: fixture.keys.tenantA.token })
    const bListAfter = await r2.list(`workspaces/${fixture.conversations.b1}/`)
    const bKey = bListBefore[0]
    const bText = bKey === undefined ? null : await r2.getText(bKey)
    const foreignPrefixDenied = all(denied(aRead, 403, "conversation_scope_denied"), denied(aWrite, 403, "conversation_scope_denied"))
    const unchanged = JSON.stringify(bListBefore) === JSON.stringify(bListAfter)
    const checkpointOwned = all(bCreate.status === 201, bListBefore.length === 1,
      typeof bKey === "string", or(bKey, "").startsWith(`workspaces/${fixture.conversations.b1}/`),
      bText !== null, !or(bText, "").includes(fixture.markers.b1))
    const pass = all(checkpointOwned, foreignPrefixDenied, unchanged)
    return {
      pass,
      observed: {
        status: aRead.status, code: or(aRead.code, ""), checkpointOwned, checkpointScoped: checkpointOwned,
        foreignPrefixDenied, foreignDenied: foreignPrefixDenied, checkpointOwnedBeforeRead: unchanged,
      },
      counts: { requests: 2, objects: bListAfter.length },
    }
  })
}

async function workspaceChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  await recorder.record("r1-9.workspace.repository_scoped", "separate repository bindings and foreign denial", async () => {
    const path = (key: string) => conversationPath(fixture, key, "workspace/repository")
    const selA1 = { repository: "https://github.com/example/project-a1", baseBranch: "main", workingBranch: "task/a1" }
    const selB1 = { repository: "https://github.com/example/project-b1", baseBranch: "main", workingBranch: "task/b1" }
    const selA2 = { repository: "https://github.com/example/project-a2", baseBranch: "main", workingBranch: "task/a2" }
    const [putA1, putB1, putA2] = await Promise.all([
      client.put(path(fixture.conversations.a1), selA1, { token: fixture.keys.tenantA.token }),
      client.put(path(fixture.conversations.b1), selB1, { token: fixture.keys.tenantB.token }),
      client.put(path(fixture.conversations.a2), selA2, { token: fixture.keys.tenantA.token }),
    ])
    const getA1 = await client.get(path(fixture.conversations.a1), { token: fixture.keys.tenantA.token })
    const cross = await client.get(path(fixture.conversations.b1), { token: fixture.keys.tenantA.token })
    const repA1 = asRecord(at(getA1.json, "workspaceRepository"))
    const repA2 = asRecord(at(putA2.json, "workspaceRepository"))
    const idA1 = stringField(repA1, "bindingID")
    const idA2 = stringField(repA2, "bindingID")
    const separate = all(typeof idA1 === "string", typeof idA2 === "string", idA1 !== idA2,
      stringField(repA1, "repository") === selA1.repository)
    const crossDenied = denied(cross, 403, "conversation_scope_denied")
    const putOk = (status: number) => status === 200 || status === 201
    const pass = all(putOk(putA1.status), putOk(putB1.status), putOk(putA2.status), getA1.status === 200, separate, crossDenied)
    return {
      pass,
      observed: {
        status: cross.status, code: or(cross.code, ""), workspaceScoped: pass,
        workspaceBindingSeparate: separate, foreignDenied: crossDenied,
      },
      counts: { requests: 5 },
    }
  })
}

async function browserChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  await recorder.record("r1-9.operator.browser_session_boundary", "browser session tenant scope, CSRF, revocation", async () => {
    const session = await openBrowserSession(ctx, fixture)
    if ("code" in session) {
      return { pass: false, observed: { status: session.status, code: session.code } }
    }
    const { sessionID, csrfToken, cookie } = session
    const headers = (override: { csrf?: string | false } = {}) => browserHeaders({
      cookie, csrfToken, sessionID,
      ...(override.csrf === undefined ? {} : { csrf: override.csrf }),
    })
    const own = await client.get(conversationPath(fixture, fixture.conversations.a1), { headers: headers() })
    const cross = await client.get(conversationPath(fixture, fixture.conversations.b1), { headers: headers() })
    const missingCsrf = await client.post(conversationPath(fixture, fixture.conversations.a1, "messages"), {
      text: fixture.markers.a1, delivery: "queue",
    }, { headers: headers({ csrf: false }) })
    const wrongCsrf = await client.post(conversationPath(fixture, fixture.conversations.a1, "messages"), {
      text: fixture.markers.a1, delivery: "queue",
    }, { headers: headers({ csrf: "wrong-csrf" }) })
    const crossWrite = await client.post(conversationPath(fixture, fixture.conversations.b1, "messages"), {
      text: fixture.markers.a1, delivery: "queue",
    }, { headers: headers() })
    const crossKeys = await client.get(`/api/tenants/${fixture.tenants.b.id}/keys`, { headers: headers() })
    const switchCross = await client.post("/api/session/agent", {
      tenantID: fixture.tenants.b.id, agentID: fixture.agents.b1.agentID,
    }, { headers: headers() })
    await session.revoke()
    const afterRevoke = await client.get(conversationPath(fixture, fixture.conversations.a1), { headers: headers() })
    const csrfDenied = all(missingCsrf.status === 403, wrongCsrf.status === 403, missingCsrf.code === "csrf_denied")
    const boundary = all(own.status === 200, denied(cross, 403, "conversation_scope_denied"),
      denied(crossWrite, 403, "conversation_scope_denied"), crossKeys.status === 403, switchCross.status === 403,
      !bodyText(cross).includes(fixture.markers.b1))
    const sessionRevoked = all(afterRevoke.status === 401, any(denied(afterRevoke, 401, "session_revoked"),
      or(afterRevoke.text, "").includes("session revoked"), or(afterRevoke.text, "").includes("unauthorized")))
    const pass = all(csrfDenied, boundary, sessionRevoked)
    return {
      pass,
      observed: {
        status: cross.status, code: or(cross.code, ""), browserBoundaryHeld: boundary, csrfDenied,
        sessionRevoked, agentSwitchDenied: switchCross.status === 403, secretsAbsent: !responseLeaks(cross.json, ctx),
      },
      counts: { requests: 9 },
    }
  })
}

async function mcpChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, db } = ctx
  await resetQuotaSeed(db)
  await applyQuotaPolicies(db, {
    account: { maxContainers: 4 },
    tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 2 }, { tenantID: fixture.tenants.b.id, maxContainers: 2 }],
  })
  await recorder.record("r1-9.mcp.principal_isolation", "MCP auth/scope/capability isolation and no credential leak", async () => {
    const absent = await client.post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { headers: MCP_ACCEPT_HEADERS })
    const operator = await client.post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { token: ctx.operatorToken, headers: MCP_ACCEPT_HEADERS })
    const started = await client.post(conversationPath(fixture, fixture.conversations.a1, "messages"), {
      text: fixture.markers.a1, delivery: "queue", idempotencyKey: `g1q-${ctx.runID}-mcp-own`,
    }, { token: fixture.keys.tenantA.token })
    const turnID = stringField(asRecord(at(started.json, "turn")), "id")
    if (!turnID) return { pass: false, observed: { status: started.status, code: or(started.code, "turn_start_failed") } }
    const rpcCall = (token: string, conversation: string, turn: string) => client.post("/mcp", {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "status", arguments: { conversation, turn } },
    }, { token, headers: MCP_ACCEPT_HEADERS })
    const own = await rpcCall(fixture.keys.tenantA.token, fixture.conversations.a1, turnID)
    const cross = await rpcCall(fixture.keys.tenantA.token, fixture.conversations.b1, "turn_1")
    const ownResult = mcpResult(own)
    const crossResult = mcpResult(cross)
    const crossText = bodyText(cross)
    const foreignDenied = all(cross.status === 200, crossResult.isError === true, crossText.includes("conversation_scope_denied"))
    const ownOk = all(own.status === 200, ownResult.isError !== true,
      stringField(asRecord(at(ownResult.structuredContent, "turn")), "id") === turnID)
    const revocable = await mintKey(client, ctx.operatorToken, {
      tenantID: fixture.tenants.a.id, name: "g1q mcp revocable", scope: { kind: "agent", agentID: fixture.agents.a1.agentID },
      capabilities: ["conversations:read"],
    })
    await revokeKey(client, ctx.operatorToken, { tenantID: revocable.tenantID, keyID: revocable.keyID })
    const revoked = await rpcCall(revocable.token, fixture.conversations.a1, turnID)
    const scopedKey = await mintKey(client, ctx.operatorToken, {
      tenantID: fixture.tenants.a.id, name: "g1q mcp read only", scope: { kind: "agent", agentID: fixture.agents.a1.agentID },
      capabilities: ["conversations:read"],
    })
    const submitDenied = await client.post("/mcp", {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "submit", arguments: { conversation: fixture.conversations.a1, text: fixture.markers.a1 } },
    }, { token: scopedKey.token, headers: MCP_ACCEPT_HEADERS })
    const capabilityDenied = all(mcpResult(submitDenied).isError === true, bodyText(submitDenied).includes("insufficient_capability"))
    const secretAbsent = all(!responseLeaks(cross.json, ctx), !bodyText(own).includes(fixture.keys.tenantA.token))
    const isolation = all(ownOk, foreignDenied, capabilityDenied, secretAbsent)
    const absentDenied = all(absent.status === 401, absent.json !== undefined,
      any(absent.code === "invalid_api_key", absent.code === "unauthorized"))
    const pass = all(absentDenied, denied(operator, 403, "operator_token_not_allowed"), isolation, denied(revoked, 401, "revoked"))
    return {
      pass,
      observed: {
        status: cross.status, code: or(cross.code, ""), mcpPrincipalScoped: isolation,
        mcpAbsentDenied: absentDenied, mcpOperatorDenied: denied(operator, 403, "operator_token_not_allowed"),
        mcpForeignDenied: foreignDenied, mcpRevokedDenied: denied(revoked, 401, "revoked"),
        mcpIsolationHeld: isolation, mcpSecretAbsent: secretAbsent,
      },
      counts: { requests: 7 },
    }
  })
}

async function activeLeaseCount(ctx: SuiteContext): Promise<number> {
  const db = ctx.db as unknown as { activeLeases?: (now?: number) => unknown[] }
  if (typeof db.activeLeases === "function") return db.activeLeases().length
  const rows = await ctx.db.prepare("SELECT lease_id FROM quota_leases WHERE expires_at > ?1").bind(Date.now()).all()
  return rows.results.length
}

async function faultChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  const setFault = ctx.seams?.platformFault
  await recorder.record("r1-9.d1.fault_variants", "D1 table fault and missing TENANCY fail closed without lease", async () => {
    if (!setFault) return { pass: false, observed: { code: "fault_seam_unavailable" } }
    const beforeLeases = await activeLeaseCount(ctx)
    let d1Closed = false
    let missingClosed = false
    try {
      await setFault("d1_table")
      const aConv = await client.get(conversationPath(fixture, fixture.conversations.a1), { token: fixture.keys.tenantA.token })
      const aLimits = await client.get("/api/limits", { token: fixture.keys.tenantA.token })
      const aMsg = await client.post(conversationPath(fixture, fixture.conversations.a1, "messages"), {
        text: fixture.markers.a1, delivery: "queue",
      }, { token: fixture.keys.tenantA.token })
      d1Closed = all(aConv.status === 503, aLimits.status === 503, aMsg.status === 503)
      await setFault("missing_tenancy")
      const mLimits = await client.get("/api/limits", { token: fixture.keys.tenantA.token })
      const mMsg = await client.post(conversationPath(fixture, fixture.conversations.a1, "messages"), {
        text: fixture.markers.a1, delivery: "queue",
      }, { token: fixture.keys.tenantA.token })
      const mConv = await client.get(conversationPath(fixture, fixture.conversations.a1), { token: fixture.keys.tenantA.token })
      missingClosed = all(mLimits.status === 503, mMsg.status === 503, mConv.status === 503)
    } finally {
      await setFault("none")
    }
    const afterLeases = await activeLeaseCount(ctx)
    const noLease = afterLeases === beforeLeases
    const pass = all(d1Closed, missingClosed, noLease)
    return {
      pass,
      observed: {
        d1FaultFailClosed: d1Closed, missingTenancyFailClosed: missingClosed,
        tableFaultFailClosed: all(d1Closed, missingClosed), failedClosed: pass,
      },
      counts: { requests: 5, leases: afterLeases - beforeLeases },
    }
  })
}

export async function runR19Extended(ctx: SuiteContext): Promise<SuiteOutput> {
  const recorder = new CheckRecorder("r1-9-extended")
  await preferencesChecks(ctx, recorder)
  await vaultChecks(ctx, recorder)
  await providerChecks(ctx, recorder)
  await seedChecks(ctx, recorder)
  await checkpointChecks(ctx, recorder)
  await workspaceChecks(ctx, recorder)
  await browserChecks(ctx, recorder)
  await mcpChecks(ctx, recorder)
  await faultChecks(ctx, recorder)
  return recorder.output(
    [
      "R1-9 extended suite covers storage/seed/checkpoint/workspace/operator-browser/MCP boundaries and offline D1 fault variants.",
      "R2 object listing uses the injected staging R2 probe; an absent probe fails the affected check rather than passing.",
      "Browser sessions use a synthetic owner login fixture and invalidate on session revocation; no real account or cookie is used.",
      "D1 table-fault and missing-TENANCY variants require the injectable platform fault seam in offline mode.",
    ],
    [
      "Deployed receipts still require user-approved staging; offline fakes do not create a deployed receipt.",
      "Real-container own/foreign seed marker probes and raw D1 timeout observability remain staging follow-ups.",
      "MCP branch tool calls and full browser UX evidence remain configured follow-ups.",
    ],
  )
}