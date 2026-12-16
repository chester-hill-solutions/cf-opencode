import { randomBytes } from "node:crypto"
import { FakeD1 } from "./test-fakes"

export interface FakeKey {
  id: string
  token: string
  tenantID: string
  agentID: string | null
  scopeKind: "tenant" | "agent" | "channel"
  slackTeamID: string | null
  channelID: string | null
  capabilities: string[]
  revoked: boolean
}

export interface FakeTurn {
  id: string
  state: string
  acceptedAt: number
  startedAt?: number
  finishedAt?: number
  sessionID?: string
  runtimeGeneration?: string
  recovery: { available: boolean; fromTurnID: string | null; verifiedAt?: number; restored: boolean }
  accounting: { state: "held" | "settled" | "unknown" }
  cancellation: { requested: boolean; observedStop: boolean; settled: boolean }
  configuration: { settingsVersion: number | null; fingerprint: string | null }
  blocked?: {
    code: string; limit: string; scope: string; used: number; max: number; state: string; at: number
    metric?: string; retryAt?: string
  }
}

export interface FakeConversation {
  key: string
  tenantID: string
  agentID: string
  phase: string
  activeTurnID: string | null
  queueDepth: number
  checkpointAt: number | null
  sessionID: string | null
  turns: FakeTurn[]
}

export type AuthOutcome =
  | { kind: "operator" }
  | { kind: "key"; key: FakeKey }
  | { kind: "denied"; response: Response }

const json = (body: unknown, status = 200, headers?: HeadersInit) => Response.json(body, { status, headers })

export interface FakeExtension {
  handle(request: Request, url: URL, deployment: FakeDeployment): Response | Promise<Response | undefined> | undefined
}

export class FakeDeployment {
  readonly db = new FakeD1()
  readonly operatorToken = "synthetic-g1q-operator-token-0123456789"
  readonly tenants = new Map<string, { id: string; slackTeamID: string; name: string }>()
  readonly agents = new Map<string, { id: string; tenantID: string; name: string }>()
  readonly agentOrder: string[] = []
  readonly channels = new Map<string, string>()
  readonly keysByID = new Map<string, FakeKey>()
  readonly keysByToken = new Map<string, FakeKey>()
  readonly conversations = new Map<string, FakeConversation>()
  readonly streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>()
  override: ((request: Request, url: URL) => Response | undefined) | undefined
  readonly extensions: FakeExtension[] = []
  private server: ReturnType<typeof Bun.serve> | undefined

  use(extension: FakeExtension): void {
    this.extensions.push(extension)
  }

  start(): string {
    this.server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => this.handle(request) })
    return this.baseUrl()
  }

  baseUrl(): string {
    const port = this.server?.port
    if (port === undefined) throw new Error("fake deployment is not started")
    return `http://127.0.0.1:${port}`
  }

  stop(): void {
    this.server?.stop(true)
    this.server = undefined
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const overridden = this.override?.(request, url)
    if (overridden) return overridden
    for (const extension of this.extensions) {
      const response = await extension.handle(request, url, this)
      if (response) return response
    }
    if (url.pathname.startsWith("/api/conversations/")) return this.handleConversation(request, url)
    if (url.pathname.startsWith("/api/tenants") || url.pathname.startsWith("/api/agents")) {
      return this.handleAdmin(request, url)
    }
    return this.handleApi(request, url)
  }

  auth(request: Request): AuthOutcome {
    const header = request.headers.get("authorization")
    if (!header?.startsWith("Bearer ")) return { kind: "denied", response: json({ error: "unauthorized" }, 401) }
    const token = header.slice(7)
    if (token === this.operatorToken) return { kind: "operator" }
    const key = this.keysByToken.get(token)
    if (key) {
      return key.revoked
        ? { kind: "denied", response: json({ ok: false, code: "revoked", error: "API key revoked" }, 401) }
        : { kind: "key", key }
    }
    if (/^ska_v1_[0-9a-f]{24}_[A-Za-z0-9_-]{43}$/.test(token)) {
      return { kind: "denied", response: json({ ok: false, code: "unknown", error: "unknown API key" }, 401) }
    }
    return { kind: "denied", response: json({ ok: false, code: "invalid_api_key", error: "invalid API key" }, 401) }
  }

  private handleAdmin(request: Request, url: URL): Response | Promise<Response> {
    const auth = this.auth(request)
    if (auth.kind !== "operator") return json({ error: "unauthorized" }, 401)
    const parts = url.pathname.split("/").filter(Boolean)
    if (parts[1] === "tenants") return this.handleTenantAdmin(request, parts)
    if (parts[1] === "agents") return this.handleAgentAdmin(request, parts)
    return json({ error: "not found" }, 404)
  }

  private handleTenantAdmin(request: Request, parts: string[]): Response | Promise<Response> {
    if (parts.length === 2 && request.method === "POST") return this.createTenant(request)
    if (parts[3] === "keys") return this.handleKeys(request, parts)
    return json({ error: "not found" }, 404)
  }

  private handleAgentAdmin(request: Request, parts: string[]): Response | Promise<Response> {
    if (parts.length === 2 && request.method === "POST") return this.createAgent(request)
    if (parts.length === 4 && parts[3] === "channels" && request.method === "PUT") {
      return this.bindChannel(request, parts[2] ?? "")
    }
    return json({ error: "not found" }, 404)
  }

  private createTenant(request: Request): Promise<Response> {
    const body = request.json() as Promise<{ id: string; slackTeamID: string; name: string }>
    return body.then(value => {
      this.tenants.set(value.id, value)
      return json({ tenant: value, created: true }, 201)
    })
  }

  private createAgent(request: Request): Promise<Response> {
    const body = request.json() as Promise<{ id: string; tenantID: string; name: string }>
    return body.then(value => {
      this.agents.set(value.id, value)
      this.agentOrder.push(value.id)
      return json({ agent: value, created: true }, 201)
    })
  }

  private bindChannel(request: Request, agentID: string): Promise<Response> {
    const body = request.json() as Promise<{ channelID: string }>
    return body.then(value => {
      this.channels.set(agentID, value.channelID)
      return json({ channel: { agentID, channelID: value.channelID }, created: true }, 201)
    })
  }

  private handleKeys(request: Request, parts: string[]): Response | Promise<Response> {
    const tenantID = parts[2] ?? ""
    const keyID = parts[4]
    if (request.method === "POST" && keyID === undefined) return this.createKey(request, tenantID)
    if (request.method === "POST" && parts[5] === "revoke" && keyID) return this.revokeKey(tenantID, keyID)
    return json({ error: "not found" }, 404)
  }

  private keyScopeKind(kind: string | undefined): "tenant" | "agent" | "channel" {
    if (kind === "agent" || kind === "channel") return kind
    return "tenant"
  }

  private keyCapabilities(capabilities: string[] | undefined): string[] {
    return capabilities ?? ["conversations:read", "conversations:submit", "conversations:control", "usage:read"]
  }

  private buildKey(value: {
    scope?: { kind?: string; agentID?: string; slackTeamID?: string; channelID?: string }; capabilities?: string[]
  }, tenantID: string): FakeKey {
    const id = randomBytes(12).toString("hex")
    const token = `ska_v1_${id}_${randomBytes(32).toString("base64url")}`
    const scope = value.scope ?? {}
    const scopeKind = this.keyScopeKind(scope.kind)
    if (scopeKind === "tenant") {
      return {
        id, token, tenantID, agentID: null, scopeKind,
        slackTeamID: null, channelID: null,
        capabilities: this.keyCapabilities(value.capabilities), revoked: false,
      }
    }
    const agentID = scope.agentID ?? null
    if (scopeKind === "agent") {
      return {
        id, token, tenantID, agentID, scopeKind,
        slackTeamID: null, channelID: null,
        capabilities: this.keyCapabilities(value.capabilities), revoked: false,
      }
    }
    return {
      id, token, tenantID, agentID, scopeKind,
      slackTeamID: scope.slackTeamID ?? null, channelID: scope.channelID ?? null,
      capabilities: this.keyCapabilities(value.capabilities), revoked: false,
    }
  }

  private createKey(request: Request, tenantID: string): Promise<Response> {
    const body = request.json() as Promise<{
      name?: string; scope?: { kind?: string; agentID?: string; slackTeamID?: string; channelID?: string }; capabilities?: string[]
    }>
    return body.then(value => {
      const key = this.buildKey(value, tenantID)
      this.keysByID.set(key.id, key)
      this.keysByToken.set(key.token, key)
      const view = {
        id: key.id, tenantID: key.tenantID, agentID: key.agentID, scopeKind: key.scopeKind,
        capabilities: key.capabilities, name: value.name ?? "",
      }
      return json({ apiKey: view, token: key.token }, 201)
    })
  }

  private revokeKey(tenantID: string, keyID: string): Response {
    const key = this.keysByID.get(keyID)
    if (!key || key.tenantID !== tenantID) return json({ error: "not found", code: "key_not_found" }, 404)
    if (key.revoked) return json({ error: "key revoked", code: "key_revoked" }, 409)
    key.revoked = true
    this.closeStream(key.token, "api_key_revoked", "API key revoked")
    return json({ apiKey: { id: key.id, tenantID: key.tenantID, revokedAt: Date.now() } })
  }

  private closeStream(token: string, code: string, message: string): void {
    const controller = this.streams.get(token)
    if (!controller) return
    this.streams.delete(token)
    try {
      controller.enqueue(new TextEncoder().encode(
        `event: error\ndata: ${JSON.stringify({ type: "error", code, message })}\n\n`,
      ))
      controller.close()
    } catch {
      // Stream was already closed by the client.
    }
  }

  private apiDirectRoute(request: Request, url: URL, auth: AuthOutcome): Response | undefined {
    if (request.method !== "GET") return undefined
    const path = url.pathname
    if (path === "/api/conversations") return this.listConversations(auth)
    if (path === "/api/usage") return this.usageRoute(request, url, auth)
    if (path === "/api/limits") return this.limitsRoute(url, auth)
    if (path === "/api/agent/preferences") return this.preferencesRoute(url, auth)
    if (path === "/api/leases") return this.leasesRoute(auth)
    return undefined
  }

  private handleApi(request: Request, url: URL): Response {
    const auth = this.auth(request)
    if (auth.kind === "denied") return auth.response
    const direct = this.apiDirectRoute(request, url, auth)
    if (direct) return direct
    if (this.operatorOnlyPath(url.pathname)) return this.operatorOnlyResponse(auth)
    return json({ error: "not found" }, 404)
  }

  private operatorOnlyPath(path: string): boolean {
    return ["/api/settings", "/api/metrics", "/api/alerts", "/api/health", "/api/onboarding/status"].includes(path)
  }

  private operatorOnlyResponse(auth: AuthOutcome): Response {
    if (auth.kind === "operator") return json({ ok: true })
    return json({ error: "operator token required", code: "operator_required" }, 403)
  }

  private listConversations(auth: AuthOutcome): Response {
    if (auth.kind !== "key") return json({ error: "operator token not allowed", code: "operator_token_not_allowed" }, 403)
    const { key } = auth
    const agentIDs = key.agentID ? [key.agentID] : this.agentOrder.filter(id => this.agents.get(id)?.tenantID === key.tenantID)
    const conversations = agentIDs.flatMap(agentID => {
      const channel = this.channels.get(agentID)
      if (!channel) return []
      return [`tenant:${key.tenantID}:agent:${agentID}:${channel}:g1q`]
    }).map(conversation => ({ key: conversation, lastSeenAt: Date.now() }))
    return json({ conversations })
  }

  private defaultAgent(tenantID: string): string | undefined {
    return this.agentOrder.find(agentID => this.agents.get(agentID)?.tenantID === tenantID)
  }

  private resolveOperatorAgent(url: URL): { tenantID: string; agentID: string } | Response {
    const tenantID = url.searchParams.get("tenantID")
    if (!tenantID) return json({ error: "tenantID is required" }, 400)
    const agentID = url.searchParams.get("agentID") ?? this.defaultAgent(tenantID)
    if (!agentID) return json({ error: "not found" }, 404)
    return { tenantID, agentID }
  }

  private scopedDenied(): Response {
    return json({ error: "conversation is outside this key's scope", code: "conversation_scope_denied" }, 403)
  }

  resolveKeyAgent(requested: string | null, key: FakeKey): { tenantID: string; agentID: string } | Response {
    if (key.agentID) {
      if (requested !== null && requested !== key.agentID) return this.scopedDenied()
      return { tenantID: key.tenantID, agentID: key.agentID }
    }
    const agentID = requested ?? this.defaultAgent(key.tenantID)
    if (!agentID) return json({ error: "not found" }, 404)
    if (this.agents.get(agentID)?.tenantID !== key.tenantID) return this.scopedDenied()
    return { tenantID: key.tenantID, agentID }
  }

  private resolveAgent(url: URL, auth: AuthOutcome): { tenantID: string; agentID: string } | Response {
    if (auth.kind === "operator") return this.resolveOperatorAgent(url)
    if (auth.kind === "key") return this.resolveKeyAgent(url.searchParams.get("agentID"), auth.key)
    return json({ error: "unauthorized" }, 401)
  }

  private limitsView(tenantID: string, agentID: string): { status: number; body: unknown } {
    const account = this.db.account
    const tenantPolicy = this.db.tenants.get(tenantID)
    if (!account || !tenantPolicy) {
      return { status: 503, body: { ok: false, code: "quota_unavailable", error: "quota authority unavailable" } }
    }
    const active = this.db.activeLeases()
    const agentUsed = active.filter(lease => lease.tenant_id === tenantID && lease.agent_id === agentID).length
    const tenantUsed = active.filter(lease => lease.tenant_id === tenantID).length
    const agentPolicy = this.db.agents.get(agentID)
    const agentLimit = Math.min(tenantPolicy.maxContainers, agentPolicy?.maxContainers ?? tenantPolicy.maxContainers)
    const day = new Date().toISOString().slice(0, 10)
    return {
      status: 200,
      body: {
        tenantID, agentID, day,
        limits: {
          containers: {
            agent: { used: agentUsed, limit: agentLimit },
            tenant: { used: tenantUsed, limit: tenantPolicy.maxContainers },
            account: { used: active.length, limit: account.maxContainers },
          },
          container_minutes: {
            scope: "tenant", day, usedMs: 0, usedMinutes: 0, limitMinutes: tenantPolicy.containerMinutesDaily,
            retryAt: new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000).toISOString(),
          },
          storage: {
            scope: "tenant", usedBytes: 0, limitBytes: tenantPolicy.storageBytes,
            usedObjects: 0, limitObjects: tenantPolicy.storageObjects,
          },
          usage_usd: {
            scope: "tenant", day, actualUSD: 0, reservedUSD: 0, usedUSD: 0, limitUSD: tenantPolicy.usageUSDaily,
            unknown: false, unknownSourceIDs: [],
            retryAt: new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000).toISOString(),
          },
        },
      },
    }
  }

  private limitsRoute(url: URL, auth: AuthOutcome): Response {
    const agent = this.resolveAgent(url, auth)
    if (agent instanceof Response) return agent
    const view = this.limitsView(agent.tenantID, agent.agentID)
    return json(view.body, view.status)
  }

  private usageRoute(_request: Request, url: URL, auth: AuthOutcome): Response {
    const agent = this.resolveAgent(url, auth)
    if (agent instanceof Response) return agent
    const view = this.limitsView(agent.tenantID, agent.agentID)
    if (view.status !== 200) return json(view.body, view.status)
    const limits = (view.body as { limits: unknown }).limits
    return json({ budgetUSD: 22, spentUSD: 0, reservedUSD: 0, limits })
  }

  private preferencesRoute(url: URL, auth: AuthOutcome): Response {
    if (auth.kind === "denied") return auth.response
    const agent = this.resolveAgent(url, auth)
    if (agent instanceof Response) return agent
    if (auth.kind !== "key") return json({ error: "operator token not allowed", code: "operator_token_not_allowed" }, 403)
    return json({ dailyBudgetUSD: 22, pollSeconds: 2 })
  }

  private leasesRoute(auth: AuthOutcome): Response {
    if (auth.kind !== "operator") return json({ error: "operator token required", code: "operator_required" }, 403)
    const active = this.db.activeLeases().map(lease => ({
      id: lease.lease_id, tenantID: lease.tenant_id, agentID: lease.agent_id, expiresAt: lease.expires_at,
    }))
    const account = this.db.account
    return json({
      cap: account?.maxContainers ?? 0,
      active,
      account: account ? { maxContainers: account.maxContainers, updatedAt: account.updatedAt } : null,
    })
  }

  parseConversationKey(key: string): { tenantID: string; agentID: string; remainder: string } | undefined {
    const match = /^tenant:([^:]+):agent:([^:]+):(.*)$/.exec(key)
    if (!match || !match[1] || !match[2]) return undefined
    return { tenantID: match[1], agentID: match[2], remainder: match[3] ?? "" }
  }

  conversationAuth(key: FakeKey, convKey: string): Response | undefined {
    const parsed = this.parseConversationKey(convKey)
    if (!parsed) return json({ error: "conversation key is not tenant scoped", code: "conversation_key_not_tenant_scoped" }, 403)
    if (key.tenantID !== parsed.tenantID || (key.agentID && key.agentID !== parsed.agentID)) {
      return json({ error: "conversation is outside this key's scope", code: "conversation_scope_denied" }, 403)
    }
    if (key.scopeKind === "channel" && !parsed.remainder.startsWith(`${key.channelID}:`)) {
      return json({ error: "conversation is outside this key's scope", code: "conversation_scope_denied" }, 403)
    }
    return undefined
  }

  ensureConversation(convKey: string): FakeConversation {
    const existing = this.conversations.get(convKey)
    if (existing) return existing
    const parsed = this.parseConversationKey(convKey)
    const conversation: FakeConversation = {
      key: convKey, tenantID: parsed?.tenantID ?? "", agentID: parsed?.agentID ?? "",
      phase: "idle", activeTurnID: null, queueDepth: 0, checkpointAt: null, sessionID: null, turns: [],
    }
    this.conversations.set(convKey, conversation)
    return conversation
  }

  private handleConversation(request: Request, url: URL): Promise<Response> | Response {
    const auth = this.auth(request)
    if (auth.kind === "denied") return auth.response
    const parts = url.pathname.split("/").filter(Boolean)
    const rawKey = parts[2] ?? ""
    let convKey: string
    try {
      convKey = decodeURIComponent(rawKey)
    } catch {
      return json({ error: "invalid conversation key" }, 400)
    }
    const suffix = parts.slice(3)
    const operatorRoute = suffix[0] === "debug" || suffix[0] === "recovery"
    if (auth.kind === "operator") {
      if (!operatorRoute) return json({ error: "operator token not allowed", code: "operator_token_not_allowed" }, 403)
      return this.handleOperatorConversation(request, convKey, suffix)
    }
    if (operatorRoute) return json({ error: "operator token required", code: "operator_required" }, 403)
    const accessError = this.conversationAuth(auth.key, convKey)
    if (accessError) return accessError
    return this.handleTenantConversation(request, convKey, suffix, auth.key)
  }

  private handleOperatorConversation(_request: Request, convKey: string, suffix: string[]): Response {
    const conversation = this.ensureConversation(convKey)
    if (suffix[0] === "recovery") {
      return json({
        conversationID: convKey, snapshotID: "snapshot-fixed-g1q", kind: "healthy",
        blockers: [], actions: ["retry"],
      })
    }
    if (suffix[0] === "debug") {
      return json({
        runtimeGeneration: `gen-${conversation.agentID || "unknown"}`, startMode: "image", snapshot: true,
        containerRunning: true, streamState: "idle", events: {}, turnObservation: {},
      })
    }
    return json({ error: "not found" }, 404)
  }

  private handleTenantMutation(convKey: string, suffix: string[]): Response {
    const conversation = this.ensureConversation(convKey)
    if (suffix[0] === "turns" && suffix[2] === "cancel") {
      return json({ ok: true, turn: this.turnView(conversation.turns[0]) })
    }
    return json({ ok: true })
  }

  private handleTurnsGet(conversation: FakeConversation, suffix: string[]): Response {
    if (suffix.length === 1) return json(this.turnList(conversation))
    if (suffix.length === 2) {
      return this.turnStatus(conversation, decodeURIComponent(suffix[1] ?? ""))
    }
    if (suffix[2] === "reply") return json({ reply: "", available: false, replay: "none" })
    return json({ ok: true })
  }

  private handleTenantGet(convKey: string, suffix: string[]): Response {
    const conversation = this.ensureConversation(convKey)
    if (suffix.length === 0) return json({ phase: conversation.phase, seen: [], pending: {} })
    if (suffix[0] === "context") return json({ ok: true })
    if (suffix[0] === "questions") return json({ questions: [] })
    if (suffix[0] === "turns") return this.handleTurnsGet(conversation, suffix)
    return json({ ok: true })
  }

  private handleTenantConversation(request: Request, convKey: string, suffix: string[], key: FakeKey): Promise<Response> | Response {
    if (suffix[0] === "events") return this.openStream(key)
    if (request.method === "POST" && suffix.join("/") === "messages") return this.messageRoute(request, convKey, key)
    if (request.method !== "GET") return this.handleTenantMutation(convKey, suffix)
    return this.handleTenantGet(convKey, suffix)
  }

  turnView(turn: FakeTurn | undefined): unknown {
    if (!turn) return undefined
    return {
      id: turn.id, state: turn.state, acceptedAt: new Date(turn.acceptedAt).toISOString(),
      ...(turn.startedAt === undefined ? {} : { startedAt: new Date(turn.startedAt).toISOString() }),
      ...(turn.finishedAt === undefined ? {} : { finishedAt: new Date(turn.finishedAt).toISOString() }),
      ...(turn.sessionID ? { sessionID: turn.sessionID } : {}),
      ...(turn.runtimeGeneration ? { runtimeGeneration: turn.runtimeGeneration } : {}),
      recovery: {
        available: turn.recovery.available, fromTurnID: turn.recovery.fromTurnID,
        ...(turn.recovery.verifiedAt === undefined ? {} : { verifiedAt: new Date(turn.recovery.verifiedAt).toISOString() }),
        restored: turn.recovery.restored,
      },
      accounting: turn.accounting, cancellation: turn.cancellation, configuration: turn.configuration,
      ...(turn.blocked ? { blocked: turn.blocked } : {}),
    }
  }

  turnList(conversation: FakeConversation) {
    return {
      phase: conversation.phase, activeTurnID: conversation.activeTurnID, queueDepth: conversation.queueDepth,
      checkpointAt: conversation.checkpointAt,
      sourceRecovery: { available: false, fromTurnID: null, restored: false },
      sessionID: conversation.sessionID,
      turns: conversation.turns.map(turn => this.turnView(turn)),
    }
  }

  private turnStatus(conversation: FakeConversation, turnID: string): Response {
    const turn = conversation.turns.find(item => item.id === turnID)
    if (!turn) return json({ error: "unknown_turn" }, 404)
    if (turn.state === "queued") this.maybeAdvanceQueued(conversation, turn)
    if (turn.state === "running" || turn.state === "accepted") this.maybeStopRunning(conversation, turn)
    return json({ turn: this.turnView(turn) })
  }

  private maybeStopRunning(conversation: FakeConversation, turn: FakeTurn): void {
    if (conversation.activeTurnID !== turn.id) return
    const tenantPolicy = this.db.tenants.get(conversation.tenantID)
    if (!tenantPolicy) return
    const active = this.db.activeLeases().filter(lease => lease.tenant_id === conversation.tenantID)
    if (active.length < tenantPolicy.maxContainers) return
    this.db.removeLease(`fake-${conversation.key}`)
    turn.state = "failed"
    turn.finishedAt = Date.now()
    turn.blocked = {
      code: "quota_exceeded", limit: "containers", scope: "tenant",
      used: active.length, max: tenantPolicy.maxContainers, state: "stopped", at: Date.now(),
    }
    conversation.phase = "idle"
    conversation.activeTurnID = null
    conversation.checkpointAt = Date.now()
  }

  private maybeAdvanceQueued(conversation: FakeConversation, turn: FakeTurn): void {
    const tenantPolicy = this.db.tenants.get(conversation.tenantID)
    if (!tenantPolicy) return
    const active = this.db.activeLeases().filter(lease => lease.tenant_id === conversation.tenantID)
    if (active.length < tenantPolicy.maxContainers) return
    const activeTurn = conversation.turns.find(item => item.id === conversation.activeTurnID)
    if (activeTurn) {
      activeTurn.state = "completed"
      activeTurn.finishedAt = Date.now()
      activeTurn.accounting = { state: "settled" }
    }
    this.db.removeLease(`fake-${conversation.key}`)
    turn.blocked = {
      code: "quota_exceeded", limit: "containers", scope: "tenant",
      used: active.length, max: tenantPolicy.maxContainers, state: "blocked", at: Date.now(),
      retryAt: new Date(Date.now() + 30_000).toISOString(),
    }
    conversation.phase = "queued"
    conversation.activeTurnID = null
    conversation.queueDepth = Math.max(1, conversation.queueDepth)
    conversation.checkpointAt = Date.now()
  }

  private quotaRefusal(
    agentID: string, tenantID: string,
  ): { status: number; body: unknown } | undefined {
    const account = this.db.account
    const tenantPolicy = this.db.tenants.get(tenantID)
    if (!account || !tenantPolicy) {
      return { status: 503, body: { ok: false, code: "quota_unavailable", error: "quota authority unavailable" } }
    }
    const active = this.db.activeLeases()
    const agentUsed = active.filter(lease => lease.tenant_id === tenantID && lease.agent_id === agentID).length
    const tenantUsed = active.filter(lease => lease.tenant_id === tenantID).length
    const agentPolicy = this.db.agents.get(agentID)
    const agentMax = Math.min(tenantPolicy.maxContainers, agentPolicy?.maxContainers ?? tenantPolicy.maxContainers)
    if (agentUsed >= agentMax) return this.refusal("agent", agentUsed, agentMax)
    if (tenantUsed >= tenantPolicy.maxContainers) return this.refusal("tenant", tenantUsed, tenantPolicy.maxContainers)
    if (active.length >= account.maxContainers) return this.refusal("account", active.length, account.maxContainers)
    return undefined
  }

  private refusal(scope: string, used: number, max: number): { status: number; body: unknown } {
    return {
      status: 429,
      body: {
        ok: false, error: "quota exceeded: containers", code: "quota_exceeded",
        quota: { limit: "containers", scope, used, max },
      },
    }
  }

  private messageRoute(request: Request, convKey: string, _key: FakeKey): Promise<Response> | Response {
    return request.json().then(body => {
      const conversation = this.ensureConversation(convKey)
      const input = body as {
        delivery?: string; idempotencyKey?: string; text?: string; model?: string; workOrder?: unknown; replaceQueue?: boolean
      }
      const forceQueue = Boolean(input.model || input.workOrder || input.replaceQueue)
      if (!forceQueue) {
        const refusal = this.quotaRefusal(conversation.agentID, conversation.tenantID)
        if (refusal) return json(refusal.body, refusal.status)
      }
      if (forceQueue && !conversation.activeTurnID) {
        const queued = this.newTurn(conversation, "queued", false)
        conversation.turns.push(queued)
        conversation.queueDepth += 1
        conversation.phase = "queued"
        return json({
          ok: true, replayed: false, queued: true, delivery: "queue",
          queue: { id: `q-${queued.id}`, position: 1, depth: conversation.queueDepth, limit: 8 },
          turn: this.turnView(queued),
        }, 202)
      }
      if (conversation.activeTurnID && (input.delivery ?? "queue") === "queue") {
        const queued = this.newTurn(conversation, "queued", false)
        conversation.turns.push(queued)
        conversation.queueDepth += 1
        conversation.phase = "queued"
        return json({
          ok: true, replayed: false, queued: true, delivery: "queue",
          queue: { id: `q-${queued.id}`, position: 1, depth: conversation.queueDepth, limit: 8 },
          turn: this.turnView(queued),
        }, 202)
      }
      const turn = this.newTurn(conversation, "running", true)
      conversation.turns.push(turn)
      conversation.activeTurnID = turn.id
      conversation.phase = "running"
      conversation.sessionID = `ses-${conversation.agentID}`
      this.db.leases.push({
        lease_id: `fake-${convKey}`, tenant_id: conversation.tenantID, agent_id: conversation.agentID,
        acquired_at: Date.now(), renewed_at: Date.now(), expires_at: Date.now() + 600_000, metered_until: Date.now(),
      })
      return json({ ok: true, replayed: false, sessionID: conversation.sessionID, turn: this.turnView(turn) })
    })
  }

  private newTurn(conversation: FakeConversation, state: string, active: boolean): FakeTurn {
    const now = Date.now()
    return {
      id: `turn_${randomBytes(8).toString("hex")}`, state, acceptedAt: now,
      ...(active ? { startedAt: now, sessionID: `ses-${conversation.agentID}`, runtimeGeneration: `gen-${conversation.agentID}` } : {}),
      recovery: { available: false, fromTurnID: null, restored: false },
      accounting: { state: active ? "held" : "unknown" },
      cancellation: { requested: false, observedStop: false, settled: false },
      configuration: { settingsVersion: 1, fingerprint: null },
    }
  }

  private openStream(key: FakeKey): Response {
    const stream = new ReadableStream<Uint8Array>({
      start: controller => {
        this.streams.set(key.token, controller)
        controller.enqueue(new TextEncoder().encode(": connected\n\n"))
      },
      cancel: () => {
        this.streams.delete(key.token)
      },
    })
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
}
