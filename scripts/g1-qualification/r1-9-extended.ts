import {
  CheckRecorder, MCP_ACCEPT_HEADERS, all, any, asRecord, at, booleanField, conversationPath, mcpPayload,
  or, responseLeaks, stringField, type SuiteContext, type SuiteOutput,
} from "./runner"
import { mintKey, revokeKey } from "./seed"
import type { HttpResult } from "./http"
import {
  bodyText, browserConversationDenied, csrfRefused, denied, extendedDocumentedResiduals, preferenceUpdateBody,
  providerTenantKeyDenied, r2PrefixOnly, sessionBindingDenied,
} from "./r1-9-extended-helpers"

function checkpointPath(ctx: SuiteContext, key: string): string {
  return conversationPath(ctx.fixture, key, "workspace/review/source-checkpoint")
}

interface BrowserOpenSession {
  sessionID: string
  csrfToken: string
  cookie: string
  origin: string
  agentScope: string
  revoke(): Promise<void>
}

function browserHeaders(input: {
  session: BrowserOpenSession
  csrf?: string | false
  origin?: string
  agentScope?: string
}): Record<string, string> {
  const headers: Record<string, string> = {
    cookie: input.session.cookie,
    origin: input.origin ?? input.session.origin,
    "x-aboiteau-session-id": input.session.sessionID,
    "x-aboiteau-agent-scope": input.agentScope ?? input.session.agentScope,
  }
  if (input.csrf !== false) headers["x-csrf-token"] = typeof input.csrf === "string" ? input.csrf : input.session.csrfToken
  return headers
}

async function openBrowserSession(
  ctx: SuiteContext,
  fixture: SuiteContext["fixture"],
): Promise<BrowserOpenSession | { status: number; code: string }> {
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
    origin: stringField(login.json, "origin") ?? "https://staging.invalid",
    agentScope: stringField(login.json, "agentScope") ?? "initial",
    revoke: async () => { await ctx.client.post("/api/g1q/browser/revoke", { sessionID }, {}) },
  }
}

function mcpResult(result: HttpResult): { isError?: boolean; structuredContent?: Record<string, unknown> } {
  const rpc = asRecord(at(mcpPayload(result), "result"))
  return { isError: booleanField(rpc, "isError"), structuredContent: asRecord(at(rpc, "structuredContent")) }
}

async function preferencesChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  await recorder.record("r1-9.storage.preferences_scoped", "own agent marker persists; sibling/foreign denied or ignored", async () => {
    const a1Branch = `g1q-${ctx.runID}-a1-pref`
    const a2Branch = `g1q-${ctx.runID}-a2-pref`
    const getA1Before = await client.get("/api/agent/preferences", { token: fixture.keys.agentA1.token })
    const updateA1 = preferenceUpdateBody(getA1Before.json, a1Branch)
    const getA2Before = await client.get(`/api/agent/preferences?agentID=${fixture.agents.a2.agentID}`, {
      token: fixture.keys.tenantA.token,
    })
    const updateA2 = preferenceUpdateBody(getA2Before.json, a2Branch)
    if (!updateA1 || !updateA2) {
      return {
        pass: false,
        observed: {
          status: getA1Before.status, code: or(getA1Before.code, ""),
          ownSnapshot: updateA1 !== undefined, siblingSnapshot: updateA2 !== undefined,
        },
      }
    }
    const putA1 = await client.put("/api/agent/preferences", updateA1, { token: fixture.keys.agentA1.token })
    const putA2 = await client.put(`/api/agent/preferences?agentID=${fixture.agents.a2.agentID}`, updateA2, {
      token: fixture.keys.tenantA.token,
    })
    const getA1 = await client.get("/api/agent/preferences", { token: fixture.keys.agentA1.token })
    const getA2 = await client.get(`/api/agent/preferences?agentID=${fixture.agents.a2.agentID}`, {
      token: fixture.keys.tenantA.token,
    })
    const cross = await client.get(`/api/agent/preferences?agentID=${fixture.agents.a2.agentID}`, {
      token: fixture.keys.agentA1.token,
    })
    const foreign = await client.get(`/api/agent/preferences?agentID=${fixture.agents.b1.agentID}`, {
      token: fixture.keys.tenantA.token,
    })
    const ownMarker = stringField(getA1.json, "workspaceBranch") === a1Branch
    const siblingMarker = stringField(getA2.json, "workspaceBranch") === a2Branch
    const crossMarker = stringField(cross.json, "workspaceBranch")
    const crossSafe = denied(cross, 403, "conversation_scope_denied") ||
      (cross.status === 200 && crossMarker === a1Branch)
    const foreignDenied = denied(foreign, 403, "conversation_scope_denied")
    const pass = all(getA1Before.status === 200, getA2Before.status === 200,
      putA1.status === 200, putA2.status === 200, ownMarker, siblingMarker, crossSafe, foreignDenied,
      !responseLeaks(cross.json, ctx), !responseLeaks(foreign.json, ctx))
    return {
      pass,
      observed: {
        status: foreign.status, code: or(foreign.code, ""), preferencesScoped: pass, foreignDenied,
        positiveControl: all(ownMarker, siblingMarker, crossSafe),
        expected: "own agent marker persists; sibling/foreign denied or ignored under real preferences route",
      },
      counts: { requests: 8 },
    }
  })
}

async function vaultChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, operatorToken } = ctx
  await recorder.record("r1-9.storage.vault_operator_allowlist", "operator vault write narrow allowlist; tenant/agent path denied", async () => {
    const aMarker = fixture.markers.a1 + "-vault"
    const bMarker = fixture.markers.b1 + "-vault"
    const path = (tenantID: string) => `/api/tenants/${tenantID}/secrets`
    const putA = await client.post(path(fixture.tenants.a.id), {
      key: "slack.client_secret", value: aMarker,
    }, { token: operatorToken })
    const putB = await client.post(path(fixture.tenants.b.id), {
      key: "slack.client_secret", value: bMarker,
    }, { token: operatorToken })
    const disallowed = await client.post(path(fixture.tenants.a.id), {
      key: "github.token", value: aMarker,
    }, { token: operatorToken })
    const tenantDenied = await client.post(path(fixture.tenants.a.id), {
      key: "slack.client_secret", value: aMarker,
    }, { token: fixture.keys.tenantA.token })
    const agentPath = await client.post(
      `/api/tenants/${fixture.tenants.a.id}/agents/${fixture.agents.a2.agentID}/secrets`,
      { key: "slack.client_secret", value: aMarker }, { token: operatorToken },
    )
    const read = await client.get(path(fixture.tenants.a.id), { token: operatorToken })
    const responses = [putA, putB, disallowed, tenantDenied, agentPath, read]
    const plaintextSecretAbsent = ![aMarker, bMarker].some(marker => responses.some(item => bodyText(item).includes(marker)))
    const writesOk = all(putA.status === 200, putB.status === 200,
      booleanField(putA.json, "ok") === true, stringField(putA.json, "key") === "slack.client_secret")
    const pass = all(writesOk, disallowed.status === 403, tenantDenied.status === 401,
      agentPath.status === 404, read.status === 405, plaintextSecretAbsent)
    return {
      pass,
      observed: {
        status: tenantDenied.status, code: or(tenantDenied.code, ""), vaultScoped: pass,
        plaintextSecretAbsent, foreignDenied: tenantDenied.status === 401,
        positiveControl: all(writesOk, disallowed.status === 403, agentPath.status === 404, read.status === 405),
        expected: "operator write accepts only allowlisted key for default agent; tenant/agent path and read denied",
        residual: "per-agent vault read/list isolation is not exposed by the narrow operator route; local matrix covers Settings DO",
      },
      counts: { requests: 6 },
    }
  })
}

async function providerSurfaceCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  await recorder.record("r1-9.storage.provider_surface_boundary", "provider route requires browser session; CSRF/malformed refused; ciphertext-at-rest residual", async () => {
    const path = "/api/agent/integrations/openai/connect/key"
    const malformed = { key: "not a provider key" }
    const absent = await client.post(path, malformed, {})
    const tenantKey = await client.post(path, malformed, { token: fixture.keys.tenantA.token })
    const session = await openBrowserSession(ctx, fixture)
    if ("code" in session) return { pass: false, observed: { status: session.status, code: session.code } }
    try {
      const noCsrf = await client.post(path, malformed, { headers: browserHeaders({ session, csrf: false }) })
      const bad = await client.post(path, malformed, { headers: browserHeaders({ session }) })
      const secretAbsent = ![absent, tenantKey, noCsrf, bad].some(item => bodyText(item).includes(malformed.key))
      const pass = all(absent.status === 401, providerTenantKeyDenied(tenantKey), csrfRefused(noCsrf),
        bad.status === 400, secretAbsent)
      return {
        pass,
        observed: {
          status: bad.status, code: or(bad.code, ""),
          foreignDenied: providerTenantKeyDenied(tenantKey), csrfDenied: csrfRefused(noCsrf),
          secretsAbsent: secretAbsent, providerCiphertextOnly: false,
          positiveControl: all(absent.status === 401, bad.status === 400),
          expected: "provider route requires an owner browser session and refuses CSRF/malformed input; ciphertext-at-rest is residual",
          residual: "provider connection ciphertext-at-rest and per-agent isolation are not observable through HTTP; local matrix covers AgentProviderStore",
        },
        counts: { requests: 4 },
      }
    } finally {
      await session.revoke().catch(() => undefined)
    }
  })
}

async function checkpointChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  await recorder.record("r1-9.checkpoints.prefix_ownership", "foreign source-checkpoint routes refused before read; R2 prefix unchanged", async () => {
    if (!ctx.r2) return { pass: false, observed: { code: "r2_probe_unavailable" } }
    const { fixture, client, r2 } = ctx
    const prefix = `workspaces/${fixture.conversations.b1}/`
    const before = await r2.list(prefix)
    const own = await client.get(checkpointPath(ctx, fixture.conversations.a1), { token: fixture.keys.tenantA.token })
    const foreignGet = await client.get(checkpointPath(ctx, fixture.conversations.b1), { token: fixture.keys.tenantA.token })
    const foreignPost = await client.post(checkpointPath(ctx, fixture.conversations.b1), {
      marker: fixture.markers.a1,
    }, { token: fixture.keys.tenantA.token })
    const after = await r2.list(prefix)
    const foreignPrefixDenied = all(denied(foreignGet, 403, "conversation_scope_denied"),
      denied(foreignPost, 403, "conversation_scope_denied"))
    const unchanged = JSON.stringify(before) === JSON.stringify(after)
    const prefixOwned = all(r2PrefixOnly(before, prefix), r2PrefixOnly(after, prefix))
    const ownReadable = all(own.status === 200, !responseLeaks(own.json, ctx))
    const pass = all(ownReadable, foreignPrefixDenied, unchanged, prefixOwned)
    return {
      pass,
      observed: {
        status: foreignGet.status, code: or(foreignGet.code, ""), checkpointOwned: prefixOwned,
        checkpointScoped: prefixOwned, foreignPrefixDenied, foreignDenied: foreignPrefixDenied,
        checkpointOwnedBeforeRead: unchanged, r2ListingOwnOnly: prefixOwned, positiveControl: ownReadable,
        expected: "foreign source-checkpoint routes denied before DO/R2; R2 prefix stable under probe",
        residual: "live source-checkpoint capture requires a prepared bound workspace and container runtime",
      },
      counts: { requests: 3, objects: before.length + after.length },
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
    const pass = all(putOk(putA1.status), putOk(putB1.status), putOk(putA2.status), getA1.status === 200, separate,
      crossDenied, !responseLeaks(getA1.json, ctx), !responseLeaks(cross.json, ctx))
    return {
      pass,
      observed: {
        status: cross.status, code: or(cross.code, ""), workspaceScoped: pass,
        workspaceBindingSeparate: separate, foreignDenied: crossDenied,
        positiveControl: all(putOk(putA1.status), putOk(putB1.status), putOk(putA2.status), getA1.status === 200),
      },
      counts: { requests: 5 },
    }
  })
}

async function browserChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  await recorder.record("r1-9.operator.browser_session_boundary", "browser session tenant scope, CSRF, origin and revocation", async () => {
    const session = await openBrowserSession(ctx, fixture)
    if ("code" in session) {
      return { pass: false, observed: { status: session.status, code: session.code } }
    }
    let revoked = false
    try {
      const ownPath = conversationPath(fixture, fixture.conversations.a1)
      const crossPath = conversationPath(fixture, fixture.conversations.b1)
      const messageBody = { text: fixture.markers.a1, delivery: "queue" }
      const own = await client.get(ownPath, { headers: browserHeaders({ session }) })
      const cross = await client.get(crossPath, { headers: browserHeaders({ session }) })
      const missingCsrf = await client.post(`${ownPath}/messages`, messageBody, {
        headers: browserHeaders({ session, csrf: false }),
      })
      const wrongCsrf = await client.post(`${ownPath}/messages`, messageBody, {
        headers: browserHeaders({ session, csrf: "wrong-csrf" }),
      })
      const wrongOrigin = await client.post(`${ownPath}/messages`, messageBody, {
        headers: browserHeaders({ session, origin: "https://evil.invalid" }),
      })
      const crossWrite = await client.post(`${crossPath}/messages`, messageBody, {
        headers: browserHeaders({ session }),
      })
      const crossKeys = await client.get(`/api/tenants/${fixture.tenants.b.id}/keys`, {
        headers: browserHeaders({ session }),
      })
      const switchCross = await client.post("/api/session/agent", {
        tenantID: fixture.tenants.b.id, agentID: fixture.agents.b1.agentID,
      }, { headers: browserHeaders({ session }) })
      const csrfDenied = all(csrfRefused(missingCsrf), csrfRefused(wrongCsrf), csrfRefused(wrongOrigin))
      const crossDenied = browserConversationDenied(cross)
      const crossWriteDenied = browserConversationDenied(crossWrite)
      const keysDenied = all(crossKeys.status === 403, sessionBindingDenied(crossKeys))
      const switchDenied = all(switchCross.status === 403, sessionBindingDenied(switchCross))
      const boundary = all(own.status === 200, crossDenied, crossWriteDenied, keysDenied, switchDenied,
        !bodyText(cross).includes(fixture.markers.b1), !responseLeaks(cross.json, ctx))
      await session.revoke()
      revoked = true
      const afterRevoke = await client.get(ownPath, { headers: browserHeaders({ session }) })
      const sessionRevoked = all(afterRevoke.status === 401,
        any(denied(afterRevoke, 401, "session_revoked"), /unauthori[sz]ed|session revoked/i.test(bodyText(afterRevoke))))
      const pass = all(csrfDenied, boundary, sessionRevoked)
      return {
        pass,
        observed: {
          status: cross.status, code: or(cross.code, ""), browserBoundaryHeld: boundary, csrfDenied,
          sessionRevoked, agentSwitchDenied: switchDenied, ownReadOk: own.status === 200,
          originRejected: csrfRefused(wrongOrigin), foreignDenied: all(crossDenied, crossWriteDenied, keysDenied),
          secretsAbsent: !responseLeaks(cross.json, ctx),
          positiveControl: own.status === 200,
        },
        counts: { requests: 11 },
      }
    } finally {
      if (!revoked) await session.revoke().catch(() => undefined)
    }
  })
}

async function mcpChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  await recorder.record("r1-9.mcp.principal_isolation", "MCP auth/scope/capability isolation and no credential leak", async () => {
    const mcpConversation = `tenant:${fixture.agents.a1.tenantID}:agent:${fixture.agents.a1.agentID}:${fixture.channels.a1}:g1q-${ctx.runID}-mcp`
    const listCall = (token?: string) => client.post("/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/list", params: {},
    }, { ...(token === undefined ? {} : { token }), headers: MCP_ACCEPT_HEADERS })
    const toolsList = await listCall(fixture.keys.tenantA.token)
    const absent = await listCall()
    const operator = await listCall(ctx.operatorToken)
    const tools = at(mcpPayload(toolsList), "result", "tools")
    const toolNames = Array.isArray(tools) ? tools.map(item => stringField(item, "name")) : []
    const toolsListed = all(toolsList.status === 200, ["status", "questions", "submit", "read", "cancel"]
      .every(name => toolNames.includes(name)))
    const rpcCall = (token: string, conversation: string) => client.post("/mcp", {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "questions", arguments: { conversation } },
    }, { token, headers: MCP_ACCEPT_HEADERS })
    const own = await rpcCall(fixture.keys.tenantA.token, mcpConversation)
    const ownResult = mcpResult(own)
    const ownQuestions = at(ownResult.structuredContent, "questions")
    const ownOk = all(own.status === 200, ownResult.isError !== true, Array.isArray(ownQuestions))
    const cross = await rpcCall(fixture.keys.tenantA.token, fixture.conversations.b1)
    const crossResult = mcpResult(cross)
    const crossText = bodyText(cross)
    const foreignDenied = all(cross.status === 200, crossResult.isError === true,
      crossText.includes("conversation_scope_denied"))
    const revocable = await mintKey(client, ctx.operatorToken, {
      tenantID: fixture.tenants.a.id, name: "g1q mcp revocable", scope: { kind: "agent", agentID: fixture.agents.a1.agentID },
      capabilities: ["conversations:read"],
    })
    await revokeKey(client, ctx.operatorToken, { tenantID: revocable.tenantID, keyID: revocable.keyID })
    const revoked = await rpcCall(revocable.token, mcpConversation)
    const scopedKey = await mintKey(client, ctx.operatorToken, {
      tenantID: fixture.tenants.a.id, name: "g1q mcp read only", scope: { kind: "agent", agentID: fixture.agents.a1.agentID },
      capabilities: ["conversations:read"],
    })
    const submitDenied = await client.post("/mcp", {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "submit", arguments: { conversation: mcpConversation, text: fixture.markers.a1 } },
    }, { token: scopedKey.token, headers: MCP_ACCEPT_HEADERS })
    const capabilityDenied = all(mcpResult(submitDenied).isError === true,
      bodyText(submitDenied).includes("insufficient_capability"))
    const secretAbsent = all(!responseLeaks(cross.json, ctx), !responseLeaks(own.json, ctx),
      !bodyText(own).includes(fixture.keys.tenantA.token))
    const isolation = all(ownOk, foreignDenied, capabilityDenied, secretAbsent)
    const absentDenied = all(absent.status === 401, absent.json !== undefined,
      any(absent.code === "invalid_api_key", absent.code === "unauthorized"))
    const pass = all(toolsListed, absentDenied, denied(operator, 403, "operator_token_not_allowed"),
      isolation, denied(revoked, 401, "revoked"))
    return {
      pass,
      observed: {
        status: cross.status, code: or(cross.code, ""), mcpPrincipalScoped: isolation,
        mcpAbsentDenied: absentDenied,
        mcpOperatorDenied: denied(operator, 403, "operator_token_not_allowed"),
        mcpForeignDenied: foreignDenied, mcpRevokedDenied: denied(revoked, 401, "revoked"),
        mcpIsolationHeld: isolation, mcpSecretAbsent: secretAbsent,
        positiveControl: all(toolsListed, ownOk),
        expected: "tools/list authenticated with MCP enabled; own questions works; foreign/revoked/capability denied",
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

async function resolverOutageProbe(ctx: SuiteContext, fault: "d1_table" | "missing_tenancy"): Promise<{
  closed: boolean
  statuses: number[]
  codes: string[]
}> {
  const { fixture, client } = ctx
  const setFault = ctx.seams?.platformFault
  if (!setFault) return { closed: false, statuses: [], codes: [] }
  const results: HttpResult[] = []
  try {
    await setFault(fault)
    results.push(
      await client.get("/api/limits", { token: fixture.keys.tenantA.token }),
      await client.get("/api/usage", { token: fixture.keys.tenantA.token }),
      await client.get("/api/agent/preferences", { token: fixture.keys.tenantA.token }),
      await client.get("/api/conversations", { token: fixture.keys.tenantA.token }),
      await client.get(conversationPath(fixture, fixture.conversations.a1), { token: fixture.keys.tenantA.token }),
      await client.post(conversationPath(fixture, fixture.conversations.a1, "messages"), {
        text: fixture.markers.a1, delivery: "queue",
      }, { token: fixture.keys.tenantA.token }),
    )
  } finally {
    await setFault("none")
  }
  const closed = results.every(item => item.status === 503 && typeof item.code === "string" && item.code.length > 0)
  return { closed, statuses: results.map(item => item.status), codes: results.map(item => item.code ?? "") }
}

async function faultChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const setFault = ctx.seams?.platformFault
  if (!setFault) return
  await recorder.record("r1-9.d1.fault_variants", "offline injected fault seam: D1/missing-TENANCY/resolver outages fail closed 503 without lease", async () => {
    const beforeLeases = await activeLeaseCount(ctx)
    const d1 = await resolverOutageProbe(ctx, "d1_table")
    const missing = await resolverOutageProbe(ctx, "missing_tenancy")
    const afterLeases = await activeLeaseCount(ctx)
    const noLease = afterLeases === beforeLeases
    const pass = all(d1.closed, missing.closed, noLease)
    return {
      pass,
      observed: {
        mode: "offline-injected-fault-seam",
        d1FaultFailClosed: d1.closed, missingTenancyFailClosed: missing.closed,
        tableFaultFailClosed: all(d1.closed, missing.closed), failedClosed: pass,
        expected: "explicitly offline injected fault seam: D1/missing-TENANCY and resolver outage probes fail closed 503",
        residual: "deployed fault injection requires a separate disposable deployment variant",
      },
      counts: { requests: 12, leases: afterLeases - beforeLeases },
    }
  })
}

export async function runR19Extended(ctx: SuiteContext): Promise<SuiteOutput> {
  const recorder = new CheckRecorder("r1-9-extended")
  const hasFaultSeam = typeof ctx.seams?.platformFault === "function"
  await preferencesChecks(ctx, recorder)
  await vaultChecks(ctx, recorder)
  await providerSurfaceCheck(ctx, recorder)
  await checkpointChecks(ctx, recorder)
  await workspaceChecks(ctx, recorder)
  await browserChecks(ctx, recorder)
  await mcpChecks(ctx, recorder)
  await faultChecks(ctx, recorder)
  return recorder.output(
    [
      "R1-9 extended suite uses real product routes for preferences, operator vault allowlist, provider surface boundary, source-checkpoint prefix denial, workspace repository bindings, browser-session boundaries and MCP principal isolation.",
      "R2 probes are read-only over the injected staging CLI contract; checkpoint prefix ownership fails closed when the probe is absent.",
      hasFaultSeam
        ? "D1 table-fault, missing-TENANCY and representative resolver-outage probes run only through the explicitly offline injected platform fault seam."
        : "D1 table-fault, missing-TENANCY and resolver-outage probes were not run on this target; they require an injectable fault seam or a separate disposable deployment variant.",
      "Provider ciphertext-at-rest, account-seed prefix isolation, live source-checkpoint capture and deployed resolver outages are explicit residuals, not claimed as deployed passes.",
    ],
    extendedDocumentedResiduals({ hasFaultSeam }),
  )
}
