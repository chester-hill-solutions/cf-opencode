import {
  CheckRecorder, apiKeyID, asRecord, conversationPath, numberField, quotaFromBody, resolveSeams,
  stringField, type CheckObservation, type SuiteContext, type SuiteOutput,
} from "./runner"
import {
  applyQuotaPolicies, deleteAccountQuotaPolicy, insertStagingLease, mintKey, resetQuotaSeed, revokeKey,
  type SeedKey,
} from "./seed"
import type { HttpResult, SseEvent, SseOpenResult, SseSession } from "./http"

function statusCode(result: HttpResult): { status: number; code: string } {
  return { status: result.status, code: result.code ?? "" }
}

function denied(result: HttpResult, status: number, code: string): boolean {
  return result.status === status && result.code === code
}

function eventCode(event: SseEvent): string | undefined {
  if (event.event !== "error" || typeof event.data !== "string") return undefined
  try {
    const parsed = asRecord(JSON.parse(event.data))
    return typeof parsed?.code === "string" ? parsed.code : undefined
  } catch {
    return undefined
  }
}

async function revokeFixtureKey(ctx: SuiteContext, key: SeedKey): Promise<boolean> {
  const seams = resolveSeams(ctx)
  try {
    if (seams.revokeKey) await seams.revokeKey(key)
    else await revokeKey(ctx.client, ctx.operatorToken, { tenantID: key.tenantID, keyID: key.keyID })
    return true
  } catch {
    return false
  }
}

interface DeniedCheck {
  recorder: CheckRecorder
  checkID: string
  expected: string
  request: () => Promise<HttpResult>
  status: number
  code: string
}

async function checkDenied(check: DeniedCheck): Promise<void> {
  await check.recorder.record(check.checkID, check.expected, async () => {
    const result = await check.request()
    const pass = denied(result, check.status, check.code)
    return {
      pass,
      observed: { status: result.status, code: result.code ?? "", foreignDenied: pass },
    }
  })
}

async function channelScopeCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  await recorder.record("r1-9.identity.channel_scope", "own 200; cross 403", async () => {
    const own = await client.get(conversationPath(fixture, fixture.conversations.a1), {
      token: fixture.keys.channelA1.token,
    })
    const cross = await client.get(conversationPath(fixture, fixture.conversations.a2), {
      token: fixture.keys.channelA1.token,
    })
    const pass = own.status === 200 && denied(cross, 403, "conversation_scope_denied")
    return {
      pass,
      observed: { status: cross.status, code: cross.code ?? "", positiveControl: own.status === 200, count: 2 },
    }
  })
}

async function identityChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client, operatorToken } = ctx
  const path = conversationPath(fixture, fixture.conversations.a1)
  await recorder.record("r1-9.identity.malformed_bearer", "401 invalid_api_key", async () => {
    const result = await client.get(path, { token: "not-a-token" })
    return { pass: denied(result, 401, "invalid_api_key"), observed: statusCode(result) }
  })
  await recorder.record("r1-9.identity.unknown_key", "401 unknown", async () => {
    const result = await client.get(path, { token: fixture.unknownKeyToken })
    return { pass: denied(result, 401, "unknown"), observed: statusCode(result) }
  })
  await recorder.record("r1-9.identity.operator_token_not_allowed", "403 operator_token_not_allowed", async () => {
    const result = await client.get(path, { token: operatorToken })
    return { pass: denied(result, 403, "operator_token_not_allowed"), observed: statusCode(result) }
  })
  await recorder.record("r1-9.identity.revoked_key", "200 revoke then 401 revoked", async () => {
    const key = fixture.keys.revocableA1
    const revoked = await revokeFixtureKey(ctx, key)
    const result = await client.get(path, { token: key.token })
    return {
      pass: revoked && denied(result, 401, "revoked"),
      observed: { status: result.status, code: result.code ?? "", count: revoked ? 1 : 0 },
    }
  })
  await checkDenied({
    recorder, checkID: "r1-9.identity.scope_cross_tenant", expected: "403 conversation_scope_denied",
    request: () => client.get(conversationPath(fixture, fixture.conversations.b1), { token: fixture.keys.tenantA.token }),
    status: 403, code: "conversation_scope_denied",
  })
  await checkDenied({
    recorder, checkID: "r1-9.identity.scope_sibling_agent", expected: "403 conversation_scope_denied",
    request: () => client.get(conversationPath(fixture, fixture.conversations.a2), { token: fixture.keys.agentA1.token }),
    status: 403, code: "conversation_scope_denied",
  })
  await checkDenied({
    recorder, checkID: "r1-9.identity.scope_legacy_key", expected: "403 conversation_key_not_tenant_scoped",
    request: () => client.get(conversationPath(fixture, fixture.conversations.legacy), { token: fixture.keys.tenantA.token }),
    status: 403, code: "conversation_key_not_tenant_scoped",
  })
  await recorder.record("r1-9.identity.positive_control", "200", async () => {
    const own = await client.get(path, { token: fixture.keys.tenantA.token })
    return { pass: own.status === 200, observed: { status: own.status, code: own.code ?? "" } }
  })
  await channelScopeCheck(ctx, recorder)
}

function conversationKeys(result: HttpResult): string[] {
  const items = asRecord(result.json)?.conversations
  if (!Array.isArray(items)) return []
  return items.map(item => stringField(item, "key")).filter((key): key is string => typeof key === "string")
}

function allTenantOwned(keys: string[], tenantID: string): boolean {
  if (keys.length === 0) return false
  return keys.every(key => key.startsWith(`tenant:${tenantID}:`))
}

function listingScopedObservation(ctx: SuiteContext, tenantList: HttpResult, agentList: HttpResult): CheckObservation {
  const tenantKeys = conversationKeys(tenantList)
  const agentKeys = conversationKeys(agentList)
  const tenantOwn = allTenantOwned(tenantKeys, ctx.fixture.tenants.a.id)
  const agentOwn = agentKeys.length === 1 && agentKeys[0] === ctx.fixture.conversations.a1
  const pass = tenantList.status === 200 && agentList.status === 200 && tenantOwn && agentOwn
  return {
    pass,
    observed: {
      status: tenantList.status, listingOwnOnly: tenantOwn && agentOwn,
      count: tenantKeys.length + agentKeys.length,
    },
  }
}

function scopedQueryObservation(own: HttpResult, cross: HttpResult, ownFlagKey: string, ownFlag: boolean): CheckObservation {
  const pass = own.status === 200 && ownFlag && denied(cross, 403, "conversation_scope_denied")
  return {
    pass,
    observed: { status: cross.status, code: cross.code ?? "", [ownFlagKey]: ownFlag },
  }
}

async function stateChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  const tenantA = fixture.keys.tenantA.token
  const routes = ["", "/context", "/turns", "/turns/turn_1", "/turns/turn_1/reply", "/events"]
  await recorder.record("r1-9.state.cross_tenant_reads", "403 conversation_scope_denied x routes", async () => {
    let deniedCount = 0
    let lastStatus = 0
    let lastCode = ""
    for (const suffix of routes) {
      const result = await client.get(conversationPath(fixture, fixture.conversations.b1, suffix), { token: tenantA })
      lastStatus = result.status
      lastCode = result.code ?? ""
      if (denied(result, 403, "conversation_scope_denied")) deniedCount += 1
    }
    const allDenied = deniedCount === routes.length
    return {
      pass: allDenied,
      observed: {
        status: lastStatus, code: lastCode, deniedCount, count: routes.length,
        deniedAll: allDenied, foreignDenied: allDenied,
      },
    }
  })
  await recorder.record("r1-9.state.nonexistent_foreign", "403 conversation_scope_denied same as foreign", async () => {
    const existing = await client.get(conversationPath(fixture, fixture.conversations.b1), { token: tenantA })
    const missing = await client.get(conversationPath(fixture, fixture.conversations.b2Missing), { token: tenantA })
    const pass = denied(existing, 403, "conversation_scope_denied") && denied(missing, 403, "conversation_scope_denied")
    return { pass, observed: { status: missing.status, code: missing.code ?? "", foreignDenied: pass } }
  })
  await recorder.record("r1-9.state.positive_control", "200 own reads", async () => {
    const ownA = await client.get(conversationPath(fixture, fixture.conversations.a1), { token: tenantA })
    const ownB = await client.get(conversationPath(fixture, fixture.conversations.b1), { token: fixture.keys.tenantB.token })
    const positive = ownA.status === 200 && ownB.status === 200
    return { pass: positive, observed: { status: ownA.status, positiveControl: positive } }
  })
  await recorder.record("r1-9.state.listing_scoped", "200 lists only own tenant/agent conversations", async () => {
    const tenantList = await client.get("/api/conversations", { token: tenantA })
    const agentList = await client.get("/api/conversations", { token: fixture.keys.agentA1.token })
    return listingScopedObservation(ctx, tenantList, agentList)
  })
  await recorder.record("r1-9.state.preferences_scoped", "own 200; pinned agent sibling query denied or ignored; foreign tenant 403", async () => {
    const own = await client.get("/api/agent/preferences", { token: fixture.keys.agentA1.token })
    const ignored = await client.get(`/api/agent/preferences?agentID=${fixture.agents.a2.agentID}`, {
      token: fixture.keys.agentA1.token,
    })
    const pinnedQuerySafe = denied(ignored, 403, "conversation_scope_denied") ||
      (ignored.status === 200 && JSON.stringify(ignored.json) === JSON.stringify(own.json))
    const cross = await client.get(`/api/agent/preferences?agentID=${fixture.agents.b1.agentID}`, {
      token: fixture.keys.tenantA.token,
    })
    const pass = own.status === 200 && pinnedQuerySafe && denied(cross, 403, "conversation_scope_denied")
    return {
      pass,
      observed: {
        status: cross.status, code: cross.code ?? "", preferencesScoped: pass,
        foreignDenied: denied(cross, 403, "conversation_scope_denied"),
      },
    }
  })
  await recorder.record("r1-9.state.usage_scoped", "own usage+limits 200; cross 403", async () => {
    const own = await client.get("/api/usage", { token: fixture.keys.agentA1.token })
    const cross = await client.get(`/api/usage?agentID=${fixture.agents.a2.agentID}`, {
      token: fixture.keys.agentA1.token,
    })
    const limits = asRecord(asRecord(own.json)?.limits)
    const observation = scopedQueryObservation(own, cross, "usageLimitsPresent", limits !== undefined)
    return {
      ...observation,
      observed: { ...observation.observed, usageScoped: observation.pass },
    }
  })
  await recorder.record("r1-9.state.operator_routes_scoped", "operator_required 403; tenants 401", async () => {
    const leases = await client.get("/api/leases", { token: tenantA })
    const tenants = await client.get("/api/tenants", { token: tenantA })
    return {
      pass: denied(leases, 403, "operator_required") && tenants.status === 401,
      observed: { status: leases.status, code: leases.code ?? "", count: 2 },
    }
  })
}

async function interactionChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  const token = fixture.keys.tenantA.token
  const base = (suffix: string) => conversationPath(fixture, fixture.conversations.b1, suffix)
  const marker = fixture.markers.a1
  const interactions: Array<{ id: string; method: string; suffix: string; body?: unknown }> = [
    { id: "question", method: "POST", suffix: "questions/q1", body: { turnID: "turn_1", decision: "once" } },
    { id: "permission", method: "POST", suffix: "permissions/p1", body: { decision: "reject" } },
    { id: "cancel", method: "POST", suffix: "turns/turn_1/cancel", body: {} },
    { id: "steer", method: "POST", suffix: "messages", body: { text: marker, delivery: "steer" } },
    { id: "interrupt", method: "POST", suffix: "messages", body: { text: marker, delivery: "interrupt", replaceQueue: true } },
    { id: "delete", method: "DELETE", suffix: "" },
  ]
  for (const item of interactions) {
    await checkDenied({
      recorder,
      checkID: `r1-9.interactions.cross_tenant_${item.id}`,
      expected: "403 conversation_scope_denied",
      request: () => client.request({
        path: base(item.suffix), method: item.method, token,
        ...(item.body === undefined ? {} : { body: item.body }),
      }),
      status: 403, code: "conversation_scope_denied",
    })
  }
}

function attemptList(ctx: SuiteContext, token: string): Array<() => Promise<HttpResult>> {
  const { fixture, client } = ctx
  const path = conversationPath(fixture, fixture.conversations.a1)
  return [
    () => client.get(path, { token }),
    () => client.get(`${path}/context`, { token }),
    () => client.get(`${path}/turns`, { token }),
    () => client.get(`${path}/turns/turn_1`, { token }),
    () => client.get(`${path}/turns/turn_1/reply`, { token }),
    () => client.get(`${path}/questions`, { token }),
    () => client.get(`${path}/events`, { token }),
    () => client.post(`${path}/messages`, { text: fixture.markers.a1, delivery: "queue" }, { token }),
    () => client.post(`${path}/messages`, { text: fixture.markers.a1, delivery: "steer" }, { token }),
    () => client.post(`${path}/turns/turn_1/cancel`, {}, { token }),
    () => client.post(`${path}/questions/q1`, { turnID: "turn_1", decision: "once" }, { token }),
    () => client.post(`${path}/permissions/p1`, { decision: "reject" }, { token }),
    () => client.request({ path, method: "DELETE", token }),
    () => client.get("/api/usage", { token }),
    () => client.get("/api/agent/preferences", { token }),
    () => client.get("/api/conversations", { token }),
  ]
}

async function immediateRevocationObservation(ctx: SuiteContext): Promise<CheckObservation> {
  const revokedKey = ctx.fixture.keys.revocableA1
  const attempts = attemptList(ctx, revokedKey.token)
  let deniedCount = 0
  for (const attempt of attempts) {
    const result = await attempt()
    if (denied(result, 401, "revoked")) deniedCount += 1
  }
  const pass = deniedCount === attempts.length
  return {
    pass,
    observed: { status: 401, code: "revoked", deniedCount, count: attempts.length, foreignDenied: pass },
  }
}

function countPostRevocation(events: SseEvent[], revokedAt: number): number {
  return events.filter(event => event.receivedAt >= revokedAt && eventCode(event) !== "api_key_revoked").length
}

function terminalLabel(matched: SseEvent | undefined): string {
  return matched && eventCode(matched) === "api_key_revoked" ? "api_key_revoked" : "none"
}

function postRevocationIncrement(after: Awaited<ReturnType<SseSession["readEvent"]>>, revokedAt: number): number {
  if (after.kind !== "event") return 0
  if (after.event.receivedAt < revokedAt) return 0
  return eventCode(after.event) === "api_key_revoked" ? 0 : 1
}

function ssePass(matched: SseEvent | undefined, latencyMs: number, postRevocationEvents: number): boolean {
  return matched !== undefined && latencyMs <= 3_000 && postRevocationEvents === 0
}

async function sseRevocationObservation(ctx: SuiteContext, open: SseOpenResult, streamKey: SeedKey): Promise<CheckObservation> {
  const seams = resolveSeams(ctx)
  if (!open.ok || !open.session) {
    return { pass: false, observed: { status: open.status, code: open.code ?? open.error ?? "sse_open_failed" } }
  }
  const session = open.session
  try {
    const startedAt = Date.now()
    const revoked = await revokeFixtureKey(ctx, { ...streamKey, keyID: apiKeyID(streamKey.token) ?? streamKey.keyID })
    if (!revoked) return { pass: false, observed: { status: open.status, code: "revoke_failed" } }
    const revokedAt = Date.now()
    const read = await session.readUntil(event => eventCode(event) === "api_key_revoked", seams.sseRevokeMaxWaitMs)
    let postRevocationEvents = countPostRevocation(read.events, revokedAt)
    const after = await session.readEvent(250)
    postRevocationEvents += postRevocationIncrement(after, revokedAt)
    const latencyMs = Date.now() - startedAt
    return {
      pass: ssePass(read.matched, latencyMs, postRevocationEvents),
      observed: {
        status: open.status, terminalFrame: terminalLabel(read.matched), latencyMs,
        eventsAfterRevocation: postRevocationEvents,
      },
      counts: { events: read.events.length, postRevocationEvents },
    }
  } finally {
    await session.cancel()
  }
}

async function sseRevocationCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  const seams = resolveSeams(ctx)
  await recorder.record("r1-9.revocation.sse_closed", "sse api_key_revoked <= 3000ms, zero post-revocation events", async () => {
    const streamKey = await mintKey(client, ctx.operatorToken, {
      tenantID: fixture.tenants.a.id, name: "g1q sse revoke", scope: { kind: "agent", agentID: fixture.agents.a1.agentID },
      capabilities: ["conversations:read"],
    })
    const open = await client.openSse({
      path: conversationPath(fixture, fixture.conversations.a1, "events"), token: streamKey.token,
      timeoutMs: seams.sseRevokeMaxWaitMs,
    })
    return sseRevocationObservation(ctx, open, streamKey)
  })
}

async function operatorTruthCheck(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  const { fixture, client } = ctx
  await recorder.record("r1-9.revocation.operator_truth", "operator limits/leases remain readable", async () => {
    const limits = await client.get(
      `/api/limits?tenantID=${fixture.tenants.a.id}&agentID=${fixture.agents.a1.agentID}`,
      { token: ctx.operatorToken },
    )
    const leases = await client.get("/api/leases", { token: ctx.operatorToken })
    const active = asRecord(leases.json)?.active
    const limitsReadable = limits.status === 200 && asRecord(limits.json)?.limits !== undefined
    const pass = limitsReadable && leases.status === 200 && Array.isArray(active)
    const leaseCount = Array.isArray(active) ? active.length : 0
    return {
      pass,
      observed: { status: limits.status, limitsReadable, leaseCount },
      counts: { leases: leaseCount },
    }
  })
}

async function revocationChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  await recorder.record("r1-9.revocation.immediate_denied", "401 revoked across reads/writes/listings", async () => {
    return immediateRevocationObservation(ctx)
  })
  await sseRevocationCheck(ctx, recorder)
  await operatorTruthCheck(ctx, recorder)
}

async function quotaContainmentSetup(ctx: SuiteContext): Promise<void> {
  const { fixture, db } = ctx
  await resetQuotaSeed(db)
  await applyQuotaPolicies(db, {
    account: { maxContainers: 3 },
    tenants: [
      { tenantID: fixture.tenants.a.id, maxContainers: 1 },
      { tenantID: fixture.tenants.b.id, maxContainers: 1 },
    ],
  })
  await insertStagingLease(db, {
    leaseID: `${fixture.runID}-a1-slot`, tenantID: fixture.agents.a1.tenantID, agentID: fixture.agents.a1.agentID,
  })
}

function quotaContainmentPass(input: {
  refused: HttpResult
  quota: { limit?: string; scope?: string; used?: number; max?: number }
  bLimits: HttpResult
  bUsed: number | undefined
}): boolean {
  const base = input.refused.status === 429 && input.refused.code === "quota_exceeded"
  const named = input.quota.limit === "containers" && input.quota.scope === "tenant" &&
    input.quota.used === 1 && input.quota.max === 1
  return base && named && input.bLimits.status === 200 && input.bUsed === 0
}

async function quotaContainmentObservation(ctx: SuiteContext): Promise<CheckObservation> {
  const { fixture, client } = ctx
  await quotaContainmentSetup(ctx)
  const refused = await client.post(
    conversationPath(fixture, fixture.conversations.a2, "messages"),
    { text: fixture.markers.a2, delivery: "queue" },
    { token: fixture.keys.tenantA.token },
  )
  const quota = quotaFromBody(refused.json)
  const bLimits = await client.get(
    `/api/limits?tenantID=${fixture.tenants.b.id}&agentID=${fixture.agents.b1.agentID}`,
    { token: ctx.operatorToken },
  )
  const bContainers = asRecord(asRecord(asRecord(bLimits.json)?.limits)?.containers)
  const bUsed = numberField(asRecord(bContainers?.tenant), "used")
  const pass = quotaContainmentPass({ refused, quota, bLimits, bUsed })
  return {
    pass,
    observed: {
      status: refused.status, code: refused.code ?? "", limit: quota.limit ?? "", scope: quota.scope ?? "",
      used: quota.used ?? -1, max: quota.max ?? -1, foreignDenied: bUsed === 0,
    },
  }
}

async function missingPolicyObservation(ctx: SuiteContext): Promise<CheckObservation> {
  const { fixture, db, client } = ctx
  await resetQuotaSeed(db)
  await applyQuotaPolicies(db, {
    account: { maxContainers: 2 },
    tenants: [{ tenantID: fixture.tenants.a.id, maxContainers: 1 }],
  })
  await deleteAccountQuotaPolicy(db)
  try {
    const result = await client.get("/api/limits", { token: fixture.keys.tenantA.token })
    const pass = denied(result, 503, "quota_unavailable")
    return { pass, observed: { status: result.status, code: result.code ?? "", failedClosed: pass } }
  } finally {
    await applyQuotaPolicies(db, { account: { maxContainers: 4 } })
  }
}

async function quotaChecks(ctx: SuiteContext, recorder: CheckRecorder): Promise<void> {
  await recorder.record("r1-9.quota.cross_tenant_containment", "429 containers tenant; B unaffected", async () => {
    return quotaContainmentObservation(ctx)
  })
  await recorder.record("r1-9.quota.missing_policy_fail_closed", "503 quota_unavailable then policy restored", async () => {
    return missingPolicyObservation(ctx)
  })
}

export async function runR19(ctx: SuiteContext): Promise<SuiteOutput> {
  const recorder = new CheckRecorder("r1-9-core")
  await identityChecks(ctx, recorder)
  await stateChecks(ctx, recorder)
  await interactionChecks(ctx, recorder)
  await revocationChecks(ctx, recorder)
  await quotaChecks(ctx, recorder)
  return recorder.output(
    [
      "Core R1-9 suite covers identity, state, interactions, revocation SSE and quota HTTP seams.",
      "Storage/seed/checkpoint/operator browser/MCP rows remain separate configured suites.",
      "D1 fault/timeout and missing-TENANCY variants require a separate disposable deployment snapshot.",
      "Quota cap refusal uses staging D1 lease rows for deterministic occupancy without extra containers.",
    ],
    [
      "Deployed receipts still require user-approved staging; offline tests do not create a deployed receipt.",
      "Lease renewal stop is covered by the R1-8 suite via an injectable timing seam.",
      "The OpenCode self-approval residual remains excluded from approval-boundary claims.",
    ],
  )
}
