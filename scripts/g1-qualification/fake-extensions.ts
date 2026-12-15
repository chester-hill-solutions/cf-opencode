import { createHash } from "node:crypto"
import type { FakeConversation, FakeDeployment, FakeExtension, FakeKey, FakeTurn } from "./fake-deployment"
import type { PlatformFaultMode } from "./seams"
import {
  SYNTHETIC_BRANCH_GRANT_FOREIGN_TOKEN, SYNTHETIC_BRANCH_GRANT_TOKEN, SYNTHETIC_CONTROL_TOKEN,
} from "./seams"
import { evaluateAlerts, type Alert } from "../../src/alerts"
import { FakeG1CBackend } from "./fake-g1c"
import { FakeLifecycleBackend, type FakeCheckpoint } from "./fake-lifecycle"
import { FakeBrowserBackend } from "./fake-browser"
import { FakeAdminRoutes } from "./fake-admin"
import { FakeWebhooks } from "./fake-webhooks"

const json = (body: unknown, status = 200, headers?: HeadersInit) => Response.json(body, { status, headers })
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")
const AGENT_TOOL_PATHS = new Set([
  "/api/agent/triage", "/api/agent/publish", "/api/agent/code-chat", "/api/agent/commit",
  "/api/agent/credential-use", "/api/agent/workspace-status",
])
const AGENT_TOOL_TOKEN = sha256("aboiteau-agent-tools:v1\0" + SYNTHETIC_CONTROL_TOKEN)
const BRANCH_EXPIRED = { expiresAt: "2020-01-01T00:00:00.000Z" }

interface FakeBranchGrant {
  tokenSHA256: string; tenantID: string; agentID: string; expiresAt: string; runID: string
  repository: string; baseBranch: string; expectedBaseCommit: string
}

function dayOf(now = Date.now()): string { return new Date(now).toISOString().slice(0, 10) }
function dayEnd(day: string): string { return new Date(Date.parse(day + "T00:00:00.000Z") + 86_400_000).toISOString() }

/** In-memory fake for the remaining offline G1 suites: storage, browser, MCP, webhooks, alerts and quota variants. */
export class FakeQualificationBackend implements FakeExtension {
  readonly r2 = new Map<string, string>()
  readonly checkpoints = new Map<string, FakeCheckpoint[]>()
  readonly workspaceRepos = new Map<string, Record<string, unknown>>()
  readonly branchGrants: FakeBranchGrant[] = []
  readonly admin: FakeAdminRoutes
  readonly webhooks: FakeWebhooks
  readonly g1c: FakeG1CBackend
  readonly lifecycle: FakeLifecycleBackend
  readonly browser: FakeBrowserBackend
  readonly metrics = new Map<string, number>()
  readonly alertMarks = new Map<string, number>()
  alerts: Alert[] = []
  outboundAttempts = 0
  faultMode: PlatformFaultMode = "none"
  private checkpointSeq = 0

  constructor(readonly deployment: FakeDeployment) {
    this.g1c = new FakeG1CBackend(deployment)
    this.lifecycle = new FakeLifecycleBackend(deployment, this.r2, this.checkpoints)
    this.admin = new FakeAdminRoutes(deployment, this.r2)
    this.webhooks = new FakeWebhooks()
    this.browser = new FakeBrowserBackend(deployment, this.admin.preferences)
    for (const grant of [
      { token: SYNTHETIC_BRANCH_GRANT_TOKEN, tenantID: "g1a", agentID: "a1", expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
      { token: SYNTHETIC_BRANCH_GRANT_FOREIGN_TOKEN, tenantID: "g1b", agentID: "missing-agent", expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
      { token: "g1q-synthetic-branch-expired-0123456789abcdef01234567", tenantID: "g1a", agentID: "a1", expiresAt: BRANCH_EXPIRED.expiresAt },
    ]) {
      this.branchGrants.push({
        tokenSHA256: sha256(grant.token), tenantID: grant.tenantID, agentID: grant.agentID,
        expiresAt: grant.expiresAt, runID: "123e4567-e89b-42d3-a456-426614174000",
        repository: "https://github.com/example/synthetic", baseBranch: "main", expectedBaseCommit: "a".repeat(40),
      })
    }
  }

  setFaultMode(mode: PlatformFaultMode): void { this.faultMode = mode }

  private bump(name: string, by = 1): void {
    this.metrics.set(name, (this.metrics.get(name) ?? 0) + by)
  }

  private authKey(request: Request): { key: FakeKey } | Response {
    const auth = this.deployment.auth(request)
    if (auth.kind === "denied") return auth.response
    if (auth.kind === "operator") return json({ error: "operator token not allowed", code: "operator_token_not_allowed" }, 403)
    return { key: auth.key }
  }

  private operatorOnly(request: Request): Response | undefined {
    const auth = this.deployment.auth(request)
    if (auth.kind === "operator") return undefined
    if (auth.kind === "denied") return auth.response
    return json({ error: "operator token required", code: "operator_required" }, 403)
  }

  private keyAgent(url: URL, key: FakeKey): { tenantID: string; agentID: string } | Response {
    return this.deployment.resolveKeyAgent(url.searchParams.get("agentID"), key)
  }

  private conversationAccess(request: Request, key: FakeKey, convKey: string): Response | undefined {
    return this.deployment.conversationAuth(key, convKey)
  }

  private parseConversation(url: URL): { convKey: string; suffix: string[] } | undefined {
    const parts = url.pathname.split("/").filter(Boolean)
    if (parts[0] !== "api" || parts[1] !== "conversations" || !parts[2]) return undefined
    try {
      return { convKey: decodeURIComponent(parts[2]), suffix: parts.slice(3) }
    } catch { return undefined }
  }

  private dayState(tenantID: string) {
    const day = dayOf()
    const row = this.deployment.db.usageDays.get(tenantID + "|" + day)
    const holds = [...this.deployment.db.usageHolds.values()].filter(hold => hold.tenant_id === tenantID)
    const reservedUSD = holds.reduce((sum, hold) => sum + hold.amount_usd, 0)
    const actualUSD = row?.actual_usd ?? 0
    const unknownSources = row && row.unknown ? (row.unknown_sources ? JSON.parse(row.unknown_sources) as string[] : ["unknown_usage"]) : []
    return { day, actualUSD, reservedUSD, unknownSources }
  }

  private storageState(tenantID: string) {
    const rows = [...this.deployment.db.storageObjects.values()].filter(row => row.tenant_id === tenantID)
    return { usedBytes: rows.reduce((sum, row) => sum + row.bytes, 0), usedObjects: rows.length }
  }

  private minutesState(tenantID: string) {
    const day = dayOf()
    const start = Date.parse(day + "T00:00:00.000Z")
    const end = start + 86_400_000
    const usedMs = this.deployment.db.minuteIntervals
      .filter(interval => interval.tenant_id === tenantID && interval.ended_at > start && interval.started_at < end)
      .reduce((sum, interval) => sum + Math.max(0, Math.min(interval.ended_at, end) - Math.max(interval.started_at, start)), 0)
    return { day, usedMs, usedMinutes: Math.round(usedMs / 1000) / 60, retryAt: dayEnd(day) }
  }

  private limitsView(tenantID: string, agentID: string): { status: number; body: unknown } {
    const db = this.deployment.db
    if (!db.account || !db.tenants.has(tenantID)) {
      return { status: 503, body: { ok: false, code: "quota_unavailable", error: "quota authority unavailable" } }
    }
    const policy = db.tenants.get(tenantID)
    if (!policy) return json({ ok: false, code: "quota_unavailable", error: "quota authority unavailable" }, 503)
    const active = db.activeLeases()
    const agentUsed = active.filter(lease => lease.tenant_id === tenantID && lease.agent_id === agentID).length
    const tenantUsed = active.filter(lease => lease.tenant_id === tenantID).length
    const agentLimit = Math.min(policy.maxContainers, db.agents.get(agentID)?.maxContainers ?? policy.maxContainers)
    const day = this.dayState(tenantID)
    const storage = this.storageState(tenantID)
    const minutes = this.minutesState(tenantID)
    return {
      status: 200,
      body: {
        tenantID, agentID, day: day.day,
        limits: {
          containers: {
            agent: { used: agentUsed, limit: agentLimit },
            tenant: { used: tenantUsed, limit: policy.maxContainers },
            account: { used: active.length, limit: db.account.maxContainers },
          },
          container_minutes: {
            scope: "tenant", day: minutes.day, usedMs: minutes.usedMs, usedMinutes: minutes.usedMinutes,
            limitMinutes: policy.containerMinutesDaily, retryAt: minutes.retryAt,
          },
          storage: {
            scope: "tenant", usedBytes: storage.usedBytes, limitBytes: policy.storageBytes,
            usedObjects: storage.usedObjects, limitObjects: policy.storageObjects,
          },
          usage_usd: {
            scope: "tenant", day: day.day, actualUSD: day.actualUSD, reservedUSD: day.reservedUSD,
            usedUSD: day.actualUSD + day.reservedUSD, limitUSD: policy.usageUSDaily,
            unknown: day.unknownSources.length > 0, unknownSourceIDs: day.unknownSources, retryAt: dayEnd(day.day),
          },
        },
      },
    }
  }

  private refusal(input: { limit: string; scope: string; used: number; max: number; extra?: Record<string, unknown> }): Response {
    const extra = input.extra ?? {}
    this.bump("quota.rejected")
    this.bump("quota.rejected." + input.limit)
    const retryAt = typeof extra.retryAt === "string" ? extra.retryAt : undefined
    const headers: Record<string, string> = retryAt ? { "retry-after": String(Math.max(1, Math.ceil((Date.parse(retryAt) - Date.now()) / 1000))) } : {}
    return json({
      ok: false, error: "quota exceeded: " + input.limit, code: "quota_exceeded",
      quota: { limit: input.limit, scope: input.scope, used: input.used, max: input.max, ...extra },
    }, 429, headers)
  }

  private containerRefusal(tenantID: string, agentID: string): Response | undefined {
    const db = this.deployment.db
    const policy = db.tenants.get(tenantID)
    if (!policy || !db.account) return undefined
    const active = db.activeLeases()
    const agentUsed = active.filter(lease => lease.tenant_id === tenantID && lease.agent_id === agentID).length
    const tenantUsed = active.filter(lease => lease.tenant_id === tenantID).length
    const agentLimit = Math.min(policy.maxContainers, db.agents.get(agentID)?.maxContainers ?? policy.maxContainers)
    if (agentUsed >= agentLimit) return this.refusal({ limit: "containers", scope: "agent", used: agentUsed, max: agentLimit })
    if (tenantUsed >= policy.maxContainers) return this.refusal({ limit: "containers", scope: "tenant", used: tenantUsed, max: policy.maxContainers })
    if (active.length >= db.account.maxContainers) return this.refusal({ limit: "containers", scope: "account", used: active.length, max: db.account.maxContainers })
    return undefined
  }

  private minutesAdmissionRefusal(tenantID: string, limit: number | null): Response | undefined {
    if (limit === null) return undefined
    const minutes = this.minutesState(tenantID)
    if (minutes.usedMinutes < limit) return undefined
    return this.refusal({ limit: "container_minutes", scope: "tenant", used: Math.ceil(minutes.usedMinutes), max: limit,
      extra: { retryAt: minutes.retryAt } })
  }

  private storageAdmissionRefusal(tenantID: string, bytes: number | null, objects: number | null): Response | undefined {
    const storage = this.storageState(tenantID)
    if (bytes !== null && storage.usedBytes >= bytes) {
      return this.refusal({ limit: "storage", scope: "tenant", used: storage.usedBytes, max: bytes,
        extra: { metric: "bytes", retryAt: dayEnd(dayOf()) } })
    }
    if (objects !== null && storage.usedObjects >= objects) {
      return this.refusal({ limit: "storage", scope: "tenant", used: storage.usedObjects, max: objects,
        extra: { metric: "objects", retryAt: dayEnd(dayOf()) } })
    }
    return undefined
  }

  private usageAdmissionRefusal(tenantID: string, limit: number | null): Response | undefined {
    if (limit === null) return undefined
    const day = this.dayState(tenantID)
    const used = day.actualUSD + day.reservedUSD
    if (day.unknownSources.length > 0) {
      return this.refusal({ limit: "usage_usd", scope: "tenant", used, max: limit,
        extra: { unknown: true, unknownSourceIDs: day.unknownSources, retryAt: dayEnd(day.day) } })
    }
    if (used + 0.1 > limit) {
      return this.refusal({ limit: "usage_usd", scope: "tenant", used: used + 0.1, max: limit, extra: { retryAt: dayEnd(day.day) } })
    }
    return undefined
  }

  private admissionRefusal(tenantID: string, agentID: string): Response | undefined {
    const db = this.deployment.db
    const policy = db.tenants.get(tenantID)
    if (!db.account || !policy) {
      this.bump("quota.unavailable")
      return json({ ok: false, code: "quota_unavailable", error: "quota authority unavailable" }, 503)
    }
    const containers = this.containerRefusal(tenantID, agentID)
    if (containers) return containers
    const minutes = this.minutesAdmissionRefusal(tenantID, policy.containerMinutesDaily)
    if (minutes) return minutes
    const storage = this.storageAdmissionRefusal(tenantID, policy.storageBytes, policy.storageObjects)
    if (storage) return storage
    return this.usageAdmissionRefusal(tenantID, policy.usageUSDaily)
  }

  private d1Fault(authKind: string, url: URL): Response | undefined {
    if (authKind !== "key") return undefined
    return this.quotaOrTenancyFault(url)
  }

  private missingTenancyFault(authKind: string, url: URL): Response | undefined {
    if (authKind !== "key" && authKind !== "operator") return undefined
    return this.quotaOrTenancyFault(url)
  }

  private quotaOrTenancyFault(url: URL): Response {
    if (url.pathname === "/api/limits" || url.pathname === "/api/usage") {
      return json({ ok: false, code: "quota_unavailable", error: "quota authority unavailable" }, 503)
    }
    return json({ ok: false, code: "tenancy_unavailable", error: "tenancy database unavailable" }, 503)
  }

  private questionsFault(authKind: string, url: URL, method: string): Response | undefined {
    if (authKind !== "key" || !url.pathname.endsWith("/questions") || method !== "GET") return undefined
    return json({ ok: false, code: "state_unavailable", error: "conversation state unavailable" }, 503)
  }

  private leaseCutoverFault(authKind: string, url: URL, method: string): Response | undefined {
    if (authKind === "denied") return undefined
    if (url.pathname === "/api/limits" || (url.pathname.endsWith("/messages") && method === "POST")) {
      return json({ ok: false, code: "lease_cutover_pending", error: "legacy lease cutover pending" }, 503)
    }
    return undefined
  }

  private faultResponse(url: URL, request: Request): Response | undefined {
    if (this.faultMode === "none") return undefined
    const authKind = this.deployment.auth(request).kind
    if (this.faultMode === "d1_table") return this.d1Fault(authKind, url)
    if (this.faultMode === "missing_tenancy") return this.missingTenancyFault(authKind, url)
    if (this.faultMode === "g1c_questions_unavailable") return this.questionsFault(authKind, url, request.method)
    if (this.faultMode === "lease_cutover") return this.leaseCutoverFault(authKind, url, request.method)
    return undefined
  }

  handle(request: Request, url: URL): Response | Promise<Response | undefined> | undefined {
    const fault = this.faultResponse(url, request)
    if (fault) return fault
    return this.dispatchRoute(request, url)
  }

  private dispatchRoute(request: Request, url: URL): Response | Promise<Response | undefined> | undefined {
    const path = url.pathname
    if (this.isBrowserRequest(request, path)) return this.browser.handle(request, url)
    if (path === "/mcp" || path === "/mcp/branches") return this.mcpRoute(request, url)
    if (AGENT_TOOL_PATHS.has(path)) return this.agentToolRoute(request, url)
    if (this.isWebhookPath(path)) return this.webhooks.route(request, url)
    const exact = this.exactRoute(request, url)
    if (exact !== undefined) return exact
    return this.prefixRoute(request, url)
  }

  private isBrowserRequest(request: Request, path: string): boolean {
    if (path === "/api/g1q/browser/login" || path === "/api/g1q/browser/revoke") return true
    return request.headers.get("cookie")?.includes("g1q-session=") === true
  }

  private isWebhookPath(path: string): boolean {
    return path.startsWith("/api/webhooks/") || path.startsWith("/api/automations/webhooks/")
  }

  private exactRoute(request: Request, url: URL): Response | Promise<Response | undefined> | undefined {
    const handlers: Record<string, () => Response | Promise<Response | undefined> | undefined> = {
      "/api/agent/preferences": () => this.admin.preferencesRoute(request, url),
      "/api/limits": () => this.limitsIfGet(request, url),
      "/api/usage": () => this.limitsIfGet(request, url),
      "/api/metrics": () => this.metricsIfGet(request),
      "/api/alerts/check": () => this.alertCheckIfPost(request),
      "/api/alerts": () => this.alertsIfGet(request),
    }
    const handler = handlers[url.pathname]
    return handler === undefined ? undefined : handler()
  }

  private prefixRoute(request: Request, url: URL): Response | Promise<Response | undefined> | undefined {
    if (url.pathname.startsWith("/api/tenants/")) return this.tenantAdminRoute(request, url)
    if (url.pathname.startsWith("/api/conversations/")) return this.conversationRoute(request, url)
    return undefined
  }

  private tenantAdminRoute(request: Request, url: URL): Response | Promise<Response> | undefined {
    if (url.pathname.includes("/secrets")) return this.admin.vaultRoute(request, url)
    if (url.pathname.includes("/provider-accounts")) return this.admin.providerRoute(request, url)
    if (url.pathname.includes("/account-seeds")) return this.admin.seedRoute(request, url)
    return undefined
  }

  private limitsIfGet(request: Request, url: URL): Response | undefined {
    return request.method === "GET" ? this.limitsRoute(request, url) : undefined
  }

  private metricsIfGet(request: Request): Response | undefined {
    return request.method === "GET" ? this.metricsRoute(request) : undefined
  }

  private alertsIfGet(request: Request): Response | undefined {
    return request.method === "GET" ? this.alertsRoute(request) : undefined
  }

  private alertCheckIfPost(request: Request): Response | Promise<Response> | undefined {
    return request.method === "POST" ? this.alertCheck(request) : undefined
  }

  async idleClose(convKey: string): Promise<void> { await this.lifecycle.idleClose(convKey) }

  async renewLease(convKey: string): Promise<void> { await this.lifecycle.renewLease(convKey) }

  private async conversationRoute(request: Request, url: URL): Promise<Response | undefined> {
    const parsed = this.parseConversation(url)
    if (!parsed) return undefined
    const { convKey, suffix } = parsed
    if (convKey.includes(":g1c-")) return this.g1c.route(request, url, convKey, suffix)
    const handlers: Array<() => Promise<Response | undefined> | Response | undefined> = [
      () => this.lifecycleConversationRoute(request, url, convKey, suffix),
      () => this.workspaceConversationRoute(request, url, convKey, suffix),
      () => this.messagePreflight(request, convKey, suffix),
      () => this.turnReadRoute(request, convKey, suffix),
    ]
    for (const handler of handlers) {
      const response = await handler()
      if (response !== undefined) return response
    }
    return undefined
  }

  private lifecycleConversationRoute(request: Request, url: URL, convKey: string, suffix: string[]): Response | Promise<Response> | undefined {
    const join = suffix.join("/")
    if (request.method === "GET" && join === "debug") return this.debugRoute(request, convKey)
    if (request.method === "POST" && join === "debug/snapshot/invalidate") return this.invalidateRoute(request, convKey)
    if (request.method === "POST" && join === "recycle") return this.recycleRoute(request, url, convKey)
    return undefined
  }

  private debugRoute(request: Request, convKey: string): Response {
    const auth = this.deployment.auth(request)
    if (auth.kind === "denied") return auth.response
    if (auth.kind !== "operator") return json({ error: "operator required", code: "operator_required" }, 403)
    return json(this.lifecycle.debugView(convKey))
  }

  private invalidateRoute(request: Request, convKey: string): Promise<Response> | Response {
    const denied = this.operatorOnly(request)
    if (denied) return denied
    return this.lifecycle.invalidateSnapshot(request, convKey)
  }

  private recycleAuth(request: Request, convKey: string): { ok: true } | Response {
    const auth = this.deployment.auth(request)
    if (auth.kind === "denied") return auth.response
    if (auth.kind === "operator") return json({ error: "operator token not allowed", code: "operator_token_not_allowed" }, 403)
    const denied = this.conversationAccess(request, auth.key, convKey)
    if (denied) return denied
    if (!auth.key.capabilities.includes("conversations:control")) {
      return json({ error: "insufficient capability", code: "insufficient_capability" }, 403)
    }
    return { ok: true }
  }

  private recycleRoute(request: Request, url: URL, convKey: string): Response {
    const auth = this.recycleAuth(request, convKey)
    if (auth instanceof Response) return auth
    return this.lifecycle.recycle(convKey, url.searchParams.get("restart") === "1")
  }

  private workspaceConversationRoute(request: Request, url: URL, convKey: string, suffix: string[]): Response | Promise<Response> | undefined {
    const join = suffix.join("/")
    if (join === "workspace/repository") return this.repositoryRoute(request, url, convKey)
    if (suffix[0] === "workspace" && suffix[1] === "review" && suffix[2] === "source-checkpoint") {
      return this.sourceCheckpointRoute(request, convKey)
    }
    return undefined
  }

  private conversationKeyAuth(request: Request, convKey: string): { ok: true } | Response {
    const auth = this.authKey(request)
    if (auth instanceof Response) return auth
    const denied = this.conversationAccess(request, auth.key, convKey)
    return denied === undefined ? { ok: true } : denied
  }

  private authFailed(auth: { ok: true } | Response): auth is Response {
    return auth instanceof Response
  }

  private repositoryRoute(request: Request, url: URL, convKey: string): Response | Promise<Response> | undefined {
    const auth = this.conversationKeyAuth(request, convKey)
    if (this.authFailed(auth)) return auth
    if (request.method === "GET") return json({ workspaceRepository: this.workspaceRepos.get(convKey) ?? null })
    if (request.method !== "PUT") return undefined
    return request.json().then(body => this.putRepository(body, convKey))
  }

  private putRepository(body: unknown, convKey: string): Response {
    const record = typeof body === "object" && body !== null ? body as Record<string, unknown> : {}
    if (typeof record.repository !== "string" || typeof record.baseBranch !== "string" || typeof record.workingBranch !== "string") {
      return json({ error: "invalid repository selection" }, 400)
    }
    const binding = {
      ...record, schemaVersion: 1, status: "bound",
      bindingID: crypto.randomUUID(), baseCommit: "a".repeat(40),
    }
    this.workspaceRepos.set(convKey, binding)
    return json({ workspaceRepository: binding }, 201)
  }

  private sourceCheckpointRoute(request: Request, convKey: string): Response | Promise<Response> {
    const auth = this.conversationKeyAuth(request, convKey)
    if (this.authFailed(auth)) return auth
    if (request.method === "GET") return this.sourceCheckpointView(convKey)
    if (request.method === "POST") return this.captureCheckpoint(request, convKey)
    return json({ error: "method not allowed" }, 405)
  }

  private sourceCheckpointView(convKey: string): Response {
    const list = this.checkpoints.get(convKey) ?? []
    const latest = list[list.length - 1]
    if (!latest) return json({ error: "source_checkpoint_missing", code: "source_checkpoint_missing" }, 404)
    return json({ available: true, checkpoint: latest })
  }

  private async messagePreflight(request: Request, convKey: string, suffix: string[]): Promise<Response | undefined> {
    if (request.method !== "POST" || suffix.join("/") !== "messages") return undefined
    const auth = this.conversationKeyAuth(request, convKey)
    if (this.authFailed(auth)) return auth
    const conversation = this.deployment.ensureConversation(convKey)
    const raw = await request.clone().json().catch(() => ({}))
    const input = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {}
    const delivery = typeof input.delivery === "string" ? input.delivery : "queue"
    if (conversation.activeTurnID && delivery === "queue") return undefined
    if (this.forcesQueue(input)) return undefined
    return this.admissionRefusal(conversation.tenantID, conversation.agentID)
  }

  private forcesQueue(input: Record<string, unknown>): boolean {
    if (typeof input.model === "string") return true
    if (input.workOrder !== undefined) return true
    return input.replaceQueue === true
  }

  private turnReadRoute(request: Request, convKey: string, suffix: string[]): Response | undefined {
    if (request.method !== "GET" || suffix[0] !== "turns" || suffix.length !== 2) return undefined
    const auth = this.conversationKeyAuth(request, convKey)
    if (this.authFailed(auth)) return auth
    if (this.faultMode === "stop_failed") return this.stopFailedTurn(convKey, decodeURIComponent(suffix[1] ?? ""))
    return this.queuedTurnRead(convKey, decodeURIComponent(suffix[1] ?? ""))
  }

  private queuedTurnRead(convKey: string, turnID: string): Response | undefined {
    const conversation = this.deployment.ensureConversation(convKey)
    const turn = conversation.turns.find(item => item.id === turnID)
    const policy = this.deployment.db.tenants.get(conversation.tenantID)
    const active = this.deployment.db.activeLeases().filter(lease => lease.tenant_id === conversation.tenantID)
    if (turn?.state !== "queued" || !policy || active.length < policy.maxContainers) return undefined
    this.blockQueuedTurn({ conversation, convKey, turn, maxContainers: policy.maxContainers, used: active.length })
    return json({ turn: this.deployment.turnView(turn) })
  }

  private blockQueuedTurn(input: {
    conversation: FakeConversation; convKey: string; turn: FakeTurn; maxContainers: number; used: number
  }): void {
    const { conversation, convKey, turn, maxContainers, used } = input
    const activeTurn = conversation.turns.find(item => item.id === conversation.activeTurnID)
    if (activeTurn) {
      activeTurn.state = "completed"
      activeTurn.finishedAt = Date.now()
      activeTurn.accounting = { state: "settled" }
    }
    this.deployment.db.leases = this.deployment.db.leases.filter(lease => lease.lease_id !== "fake-" + convKey)
    turn.blocked = {
      code: "quota_exceeded", limit: "containers", scope: "tenant", used,
      max: maxContainers, state: "blocked", at: Date.now(), retryAt: new Date(Date.now() + 30_000).toISOString(),
    }
    conversation.phase = "queued"
    conversation.activeTurnID = null
    conversation.queueDepth = Math.max(1, conversation.queueDepth)
    this.bump("quota.blocked")
    this.bump("quota.blocked.containers")
  }

  private async captureCheckpoint(request: Request, convKey: string): Promise<Response> {
    const conversation = this.deployment.ensureConversation(convKey)
    const raw = await request.json().catch(() => ({}))
    const body = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {}
    const bytes = this.checkpointBytes(body)
    const marker = typeof body.marker === "string" ? body.marker : "checkpoint-" + this.checkpointSeq
    const refusal = this.storageProjectionRefusal(conversation.tenantID, bytes)
    if (refusal) return refusal
    return this.writeCheckpoint(convKey, conversation, bytes, marker)
  }

  private checkpointBytes(body: Record<string, unknown>): number {
    const value = body.bytes
    const valid = typeof value === "number" && Number.isFinite(value) && value > 0
    return valid ? Math.floor(value) : 64
  }

  private storageProjectionRefusal(tenantID: string, bytes: number): Response | undefined {
    const policy = this.deployment.db.tenants.get(tenantID)
    if (!policy) return undefined
    const storage = this.storageState(tenantID)
    const projectedBytes = storage.usedBytes + bytes
    const projectedObjects = storage.usedObjects + 1
    if (policy.storageBytes !== null && projectedBytes > policy.storageBytes) {
      this.bump("quota.storage_rejected")
      this.bump("quota.storage_rejected.storage")
      return this.refusal({ limit: "storage", scope: "tenant", used: projectedBytes, max: policy.storageBytes,
        extra: { metric: "bytes", retryAt: dayEnd(dayOf()) } })
    }
    if (policy.storageObjects !== null && projectedObjects > policy.storageObjects) {
      this.bump("quota.storage_rejected")
      this.bump("quota.storage_rejected.storage")
      return this.refusal({ limit: "storage", scope: "tenant", used: projectedObjects, max: policy.storageObjects,
        extra: { metric: "objects", retryAt: dayEnd(dayOf()) } })
    }
    return undefined
  }

  private writeCheckpoint(convKey: string, conversation: FakeConversation, bytes: number, marker: string): Response {
    this.checkpointSeq += 1
    const checkpoint: FakeCheckpoint = {
      id: "ckpt-" + this.checkpointSeq, key: "workspaces/" + convKey + "/workspace-" + this.checkpointSeq + ".tar.gz",
      bytes, createdAt: Date.now(),
    }
    this.r2.set(checkpoint.key, "enc:" + Buffer.from(marker).reverse().toString("base64"))
    this.deployment.db.storageObjects.set(checkpoint.key, {
      object_key: checkpoint.key, tenant_id: conversation.tenantID, agent_id: conversation.agentID,
      bytes, updated_at: checkpoint.createdAt,
    })
    const list = this.checkpoints.get(convKey) ?? []
    list.push(checkpoint)
    this.checkpoints.set(convKey, list)
    const stateTurn = conversation.turns[conversation.turns.length - 1]
    if (stateTurn) stateTurn.recovery.available = true
    conversation.checkpointAt = checkpoint.createdAt
    this.bump("quota.storage_reserved")
    return json({ ok: true, checkpoint }, 201)
  }
  private stopFailedTurn(convKey: string, turnID: string): Response {
    const conversation = this.deployment.ensureConversation(convKey)
    const turn = conversation.turns.find(item => item.id === turnID)
    const policy = this.deployment.db.tenants.get(conversation.tenantID)
    if (!turn || !policy) return json({ error: "unknown_turn" }, 404)
    const active = this.deployment.db.activeLeases().filter(lease => lease.tenant_id === conversation.tenantID)
    if ((turn.state === "running" || turn.state === "accepted") && active.length > policy.maxContainers) {
      turn.blocked = {
        code: "quota_exceeded", limit: "containers", scope: "tenant", used: active.length,
        max: policy.maxContainers, state: "blocked", at: Date.now(),
        retryAt: new Date(Date.now() + 30_000).toISOString(),
      }
      this.bump("quota.lease.stop_failed")
      return json({ turn: this.deployment.turnView(turn) })
    }
    return json({ turn: this.deployment.turnView(turn) })
  }

  private limitsRoute(request: Request, url: URL): Response {
    const auth = this.deployment.auth(request)
    if (auth.kind === "denied") return auth.response
    let agent: { tenantID: string; agentID: string } | Response
    if (auth.kind === "operator") {
      const tenantID = url.searchParams.get("tenantID")
      if (!tenantID) return json({ error: "tenantID is required" }, 400)
      const agentID = url.searchParams.get("agentID") ?? this.deployment.agentOrder.find(id => this.deployment.agents.get(id)?.tenantID === tenantID)
      if (!agentID) return json({ error: "not found" }, 404)
      agent = { tenantID, agentID }
    } else {
      agent = this.keyAgent(url, auth.key)
    }
    if (agent instanceof Response) return agent
    const view = this.limitsView(agent.tenantID, agent.agentID)
    if (view.status !== 200) return json(view.body, view.status)
    if (url.pathname === "/api/usage") {
      const limits = (view.body as { limits: unknown }).limits
      return json({ budgetUSD: 22, spentUSD: 0, reservedUSD: 0, limits })
    }
    return json(view.body)
  }

  private metricsRoute(request: Request): Response {
    const denied = this.operatorOnly(request); if (denied) return denied
    return json({ date: dayOf(), metrics: Object.fromEntries(this.metrics) })
  }

  private async alertCheck(request: Request): Promise<Response> {
    const denied = this.operatorOnly(request)
    if (denied) return denied
    const raw = await request.json().catch(() => ({}))
    const input = typeof raw === "object" && raw !== null ? raw as { spendUSD?: unknown; budgetUSD?: unknown } : {}
    const active = this.deployment.db.activeLeases()
    const evaluated = evaluateAlerts({
      metrics: Object.fromEntries(this.metrics),
      spendUSD: typeof input.spendUSD === "number" ? input.spendUSD : 0,
      budgetUSD: typeof input.budgetUSD === "number" ? input.budgetUSD : 0,
      leases: { cap: this.deployment.db.account?.maxContainers ?? 0, active: active.length },
      marks: Object.fromEntries(this.alertMarks),
    })
    this.advanceAlertMarks(evaluated)
    this.alerts = evaluated
    return json({ date: dayOf(), alerts: evaluated })
  }

  private advanceAlertMarks(evaluated: Alert[]): void {
    for (const alert of evaluated) {
      if (alert.name === "budget") continue
      if (alert.value > (this.alertMarks.get(alert.name) ?? 0)) this.alertMarks.set(alert.name, alert.value)
    }
  }

  private alertsRoute(request: Request): Response {
    const denied = this.operatorOnly(request); if (denied) return denied
    return json({ alerts: this.alerts })
  }

  private mcpCapability(name: string, args: Record<string, unknown>): string {
    if (name === "submit") return args.delivery === "steer" || args.delivery === "interrupt" ? "conversations:control" : "conversations:submit"
    if (name === "cancel" || name === "answer") return "conversations:control"
    return "conversations:read"
  }

  private async mcpDenial(key: FakeKey, conv: string, capability: string): Promise<{ status: number; code: string } | undefined> {
    const denial = this.deployment.conversationAuth(key, conv)
    if (denial) {
      const body = await denial.clone().json() as { code?: string }
      return { status: denial.status, code: body.code ?? "denied" }
    }
    if (!key.capabilities.includes(capability)) return { status: 403, code: "insufficient_capability" }
    return undefined
  }

  private argText(args: Record<string, unknown>, key: string): string {
    const value = args[key]
    if (typeof value === "string") return value
    return value === undefined ? "" : String(value)
  }

  private mcpSuffix(name: string, args: Record<string, unknown>): string {
    const turn = encodeURIComponent(this.argText(args, "turn"))
    if (name === "submit") return "/messages"
    if (name === "questions") return "/questions"
    if (name === "status" || name === "wait") return "/turns/" + turn
    if (name === "read") return "/turns/" + turn + "/reply"
    if (name === "cancel") return "/turns/" + turn + "/cancel"
    return "/questions/" + encodeURIComponent(this.argText(args, "questionID"))
  }

  private mcpForwardBody(name: string, args: Record<string, unknown>): unknown {
    if (name === "submit") return { text: args.text, delivery: args.delivery, idempotencyKey: args.idempotencyKey }
    if (name === "cancel") return {}
    if (name === "answer") return { turnID: args.turn, decision: args.decision, answer: args.answer }
    return undefined
  }

  private mcpParams(params: { name?: unknown; arguments?: Record<string, unknown> } | undefined): { name: string; args: Record<string, unknown> } {
    const name = typeof params?.name === "string" ? params.name : ""
    const args = params?.arguments ?? {}
    return { name, args }
  }

  private async mcpToolCall(request: Request, key: FakeKey, id: unknown, params: { name?: unknown; arguments?: Record<string, unknown> } | undefined): Promise<Response> {
    const { name, args } = this.mcpParams(params)
    const conv = typeof args.conversation === "string" ? args.conversation : ""
    const denial = await this.mcpDenial(key, conv, this.mcpCapability(name, args))
    if (denial) return this.mcpError(id, denial.status + " " + denial.code)
    return this.mcpForwardCall(request, { id, name, args, conv })
  }

  private async mcpForwardCall(request: Request, input: { id: unknown; name: string; args: Record<string, unknown>; conv: string }): Promise<Response> {
    const forwardBody = this.mcpForwardBody(input.name, input.args)
    const init: RequestInit = forwardBody === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(forwardBody),
    }
    const token = (request.headers.get("authorization") ?? "").slice(7)
    const headers = { ...(init.headers as Record<string, string> | undefined), authorization: "Bearer " + token }
    const response = await fetch(this.deployment.baseUrl() + "/api/conversations/" + encodeURIComponent(input.conv) + this.mcpSuffix(input.name, input.args), {
      ...init, headers,
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) {
      const code = (payload as { code?: string }).code ?? "request_failed"
      return this.mcpError(input.id, response.status + " " + code)
    }
    return json({ jsonrpc: "2.0", id: input.id, result: {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload,
    } })
  }

  private mcpError(id: unknown, text: string): Response {
    return json({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }], structuredContent: {} } })
  }

  private async mcpRoute(request: Request, url: URL): Promise<Response> {
    if (url.pathname === "/mcp/branches") return this.branchMcpRoute(request)
    const auth = this.deployment.auth(request)
    if (auth.kind === "denied") return auth.response
    if (auth.kind === "operator") return json({ error: "operator token is not allowed on tenant routes", code: "operator_token_not_allowed" }, 403)
    let body: Record<string, unknown>
    try { body = await request.json() as Record<string, unknown> } catch { return json({ error: "invalid json" }, 400) }
    const id = body.id ?? 1
    if (body.method === "tools/list") {
      const tools = ["submit", "status", "wait", "read", "cancel", "questions", "answer"].map(name => ({ name }))
      return json({ jsonrpc: "2.0", id, result: { tools } })
    }
    if (body.method !== "tools/call") return json({ jsonrpc: "2.0", id, result: { ok: true } })
    const params = body.params as { name?: unknown; arguments?: Record<string, unknown> } | undefined
    return this.mcpToolCall(request, auth.key, id, params)
  }

  private branchGrantFor(request: Request): FakeBranchGrant | Response {
    const authHeader = request.headers.get("authorization") ?? ""
    const match = /^Bearer ([a-zA-Z0-9_-]{32,128})$/.exec(authHeader)
    if (!match?.[1] || match[1] === this.deployment.operatorToken) return new Response(null, { status: 401 })
    const digest = sha256(match[1])
    const grants = this.branchGrants.filter(grant => grant.tokenSHA256 === digest)
    const grant = grants.length === 1 ? grants[0] : undefined
    if (!grant || Date.parse(grant.expiresAt) <= Date.now()) return new Response(null, { status: 401 })
    const agent = this.deployment.agents.get(grant.agentID)
    if (!agent || agent.tenantID !== grant.tenantID) return new Response(null, { status: 403 })
    return grant
  }

  private async branchMcpRoute(request: Request): Promise<Response> {
    const grant = this.branchGrantFor(request)
    if (grant instanceof Response) return grant
    let body: Record<string, unknown>
    try { body = await request.json() as Record<string, unknown> } catch { return json({ error: "invalid json" }, 400) }
    const id = body.id ?? 1
    if (body.method === "tools/list") return json({ jsonrpc: "2.0", id, result: { tools: [{ name: "list_branches" }] } })
    const result = { runID: grant.runID, repository: grant.repository, baseBranch: grant.baseBranch,
      expectedBaseCommit: grant.expectedBaseCommit, expiresAt: grant.expiresAt, branches: [] }
    return json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result } })
  }
  private agentToolRoute(request: Request, url: URL): Response {
    const convKey = request.headers.get("x-aboiteau-conversation") ?? ""
    if (!/^tenant:[^:]+:agent:[^:]+:.+$/.test(convKey)) return json({ error: "invalid conversation key" }, 400)
    const authHeader = request.headers.get("authorization") ?? ""
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : ""
    if (token !== AGENT_TOOL_TOKEN) {
      return json({ error: "control-token derived agent tool token required", code: "agent_tool_token_rejected" }, 403)
    }
    if (!convKey.startsWith("tenant:g1a:agent:a1:")) {
      return json({ error: "conversation outside agent tool grant", code: "agent_tool_scope_denied" }, 403)
    }
    return json({ ok: true, tool: url.pathname.split("/").pop() ?? "" })
  }


}

export function fakeAgentToolToken(): string { return AGENT_TOOL_TOKEN }
