import type { FakeDeployment } from "./fake-deployment"

export interface FakePreference {
  version: number
  workspaceBranch: string
  workspaceRepo: string
  model: string
  pollSeconds: number
  streaming: boolean
  dailyBudgetUSD: number
}
interface FakeBrowserSession { sessionID: string; tenantID: string; agentID: string; csrf: string; revoked: boolean }
const json = (body: unknown, status = 200) => Response.json(body, { status })

type BrowserSessionResult = FakeBrowserSession | Response

export class FakeBrowserBackend {
  readonly sessions = new Map<string, FakeBrowserSession>()

  constructor(
    private readonly deployment: FakeDeployment,
    private readonly preferences: Map<string, FakePreference>,
  ) {}

  async handle(request: Request, url: URL): Promise<Response | undefined> {
    if (this.isLogin(url)) return this.login(request)
    if (this.isRevoke(url)) return this.revoke(request)
    if (!request.headers.get("cookie")?.includes("g1q-session=")) return undefined
    return this.route(request, url)
  }

  private isLogin(url: URL): boolean {
    return url.pathname === "/api/g1q/browser/login"
  }

  private isRevoke(url: URL): boolean {
    return url.pathname === "/api/g1q/browser/revoke"
  }

  private login(request: Request): Promise<Response> | Response {
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405)
    return request.json().then(body => this.createSession(body))
  }

  private createSession(body: unknown): Response {
    const record = body as { tenantID?: unknown; agentID?: unknown }
    if (typeof record.tenantID !== "string" || typeof record.agentID !== "string") return json({ error: "invalid login" }, 400)
    if (this.tenantOrAgentMissing(record.tenantID, record.agentID)) return json({ error: "not found" }, 404)
    const sessionID = "g1q-session-" + crypto.randomUUID()
    const csrf = "g1q-csrf-" + crypto.randomUUID()
    const session: FakeBrowserSession = { sessionID, tenantID: record.tenantID, agentID: record.agentID, csrf, revoked: false }
    this.sessions.set(sessionID, session)
    return json({
      sessionID, csrfToken: csrf, cookie: "g1q-session=" + sessionID,
      origin: "https://staging.invalid", agentScope: "initial",
      binding: { tenantID: record.tenantID, agentID: record.agentID },
    }, 201)
  }

  private tenantOrAgentMissing(tenantID: string, agentID: string): boolean {
    return !this.deployment.tenants.has(tenantID) || !this.deployment.agents.has(agentID)
  }

  private revoke(request: Request): Promise<Response> | Response {
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405)
    return request.json().then(body => {
      const sessionID = (body as { sessionID?: unknown }).sessionID
      const session = typeof sessionID === "string" ? this.sessions.get(sessionID) : undefined
      if (!session) return json({ error: "not found" }, 404)
      session.revoked = true
      return json({ ok: true, revokedAt: Date.now() })
    })
  }

  private cookie(request: Request): FakeBrowserSession | undefined {
    const cookie = request.headers.get("cookie") ?? ""
    const match = /(?:^|;\s*)g1q-session=([^;]+)/.exec(cookie)
    if (!match?.[1]) return undefined
    return this.sessions.get(match[1])
  }

  private session(request: Request): BrowserSessionResult {
    const session = this.cookie(request)
    if (!session) return json({ error: "unauthorized" }, 401)
    if (session.revoked) return json({ error: "session revoked", code: "session_revoked" }, 401)
    return session
  }

  private async route(request: Request, url: URL): Promise<Response> {
    const session = this.session(request)
    if (session instanceof Response) return session
    const sessionResponse = this.sessionRoute(session, request, url)
    if (sessionResponse !== undefined) return sessionResponse
    return this.apiRoute(session, request, url)
  }

  private sessionRoute(session: FakeBrowserSession, request: Request, url: URL): Promise<Response> | Response | undefined {
    if (url.pathname === "/api/session" && request.method === "GET") return this.sessionView(session)
    if (url.pathname === "/api/session/agent" && request.method === "POST") return this.agentSwitch(session, request)
    return undefined
  }

  private sessionView(session: FakeBrowserSession): Response {
    return json({
      user: { id: "g1q-owner" }, session: { id: session.sessionID },
      binding: { tenantID: session.tenantID, agentID: session.agentID }, csrfToken: session.csrf,
    })
  }

  private agentSwitch(session: FakeBrowserSession, request: Request): Promise<Response> | Response {
    if (this.csrfInvalid(session, request)) return json({ error: "csrf required", code: "csrf_denied" }, 403)
    const headerSession = request.headers.get("x-aboiteau-session-id")
    if (headerSession !== null && headerSession !== session.sessionID) {
      return json({ error: "sign in again", code: "session_mismatch" }, 401)
    }
    return request.json().catch(() => ({})).then(body => this.agentSwitchDecision(session, body))
  }

  private csrfInvalid(session: FakeBrowserSession, request: Request): boolean {
    return request.headers.get("x-csrf-token") !== session.csrf || request.headers.get("origin") !== "https://staging.invalid"
  }

  private agentSwitchDecision(session: FakeBrowserSession, body: unknown): Response {
    const input = body as { tenantID?: unknown; agentID?: unknown }
    if (input.tenantID !== session.tenantID) return json({ error: "session is bound to another tenant" }, 403)
    if (input.agentID !== session.agentID) return json({ error: "agent switch denied" }, 403)
    return json({ ok: true, binding: { tenantID: session.tenantID, agentID: session.agentID } })
  }

  private async apiRoute(session: FakeBrowserSession, request: Request, url: URL): Promise<Response> {
    const parts = url.pathname.split("/").filter(Boolean)
    if (parts[0] === "api" && parts[1] === "agent" && parts[2] === "integrations") {
      return this.providerSurfaceRoute(session, request, url)
    }
    return this.resourceRoute(session, request, parts)
  }

  private async resourceRoute(session: FakeBrowserSession, request: Request, parts: string[]): Promise<Response> {
    if (parts[0] === "api" && parts[1] === "tenants") return this.tenantRoute(session, request, parts)
    if (parts[0] === "api" && parts[1] === "usage" && request.method === "GET") return this.usageView(session)
    if (parts[0] === "api" && parts[1] === "conversations") return this.conversationRoute(session, request, parts)
    return json({ error: "not found" }, 404)
  }

  private providerSurfaceRoute(session: FakeBrowserSession, request: Request, url: URL): Promise<Response> | Response {
    if (request.method !== "GET" && this.csrfInvalid(session, request)) {
      return json({ error: "invalid csrf token" }, 403)
    }
    if (request.method !== "POST" || url.pathname !== "/api/agent/integrations/openai/connect/key") {
      return json({ error: "Unsupported provider request." }, 400)
    }
    return request.json().catch(() => null).then(body => {
      const key = body && typeof body === "object" ? (body as { key?: unknown }).key : undefined
      if (typeof key !== "string" || !/^[!-~]{1,8192}$/.test(key)) {
        return json({ error: "Unsupported provider request." }, 400)
      }
      return json({ error: "provider runtime unavailable" }, 503)
    })
  }

  private tenantRoute(session: FakeBrowserSession, request: Request, parts: string[]): Response {
    if (parts[3] !== "keys" || request.method !== "GET") return json({ error: "not found" }, 404)
    if (parts[2] !== session.tenantID) return json({ error: "session is bound to another tenant" }, 403)
    return json({ keys: [] })
  }

  private usageView(session: FakeBrowserSession): Response {
    const pref = this.preferences.get(session.tenantID + ":" + session.agentID)
    return json({ budgetUSD: pref === undefined ? 22 : pref.dailyBudgetUSD, spentUSD: 0, reservedUSD: 0 })
  }

  private conversationRoute(session: FakeBrowserSession, request: Request, parts: string[]): Promise<Response> | Response {
    let convKey: string
    try { convKey = decodeURIComponent(parts[2] ?? "") } catch { return json({ error: "invalid conversation key" }, 400) }
    const parsed = this.deployment.parseConversationKey(convKey)
    if (!parsed) return json({ error: "conversation key is not tenant scoped", code: "conversation_key_not_tenant_scoped" }, 403)
    if (this.outsideSession(session, parsed)) {
      return json({ error: "conversation is outside this session's scope", code: "conversation_scope_denied" }, 403)
    }
    if (request.method !== "GET") return this.conversationMutation(session, request)
    return json(this.conversationRead(convKey, parts.slice(3)))
  }

  private outsideSession(session: FakeBrowserSession, parsed: { tenantID: string; agentID: string }): boolean {
    return parsed.tenantID !== session.tenantID || parsed.agentID !== session.agentID
  }

  private conversationMutation(session: FakeBrowserSession, request: Request): Response {
    if (this.csrfInvalid(session, request)) return json({ error: "csrf required", code: "csrf_denied" }, 403)
    return json({ ok: true }, 202)
  }

  private conversationRead(convKey: string, suffix: string[]): unknown {
    const conversation = this.deployment.ensureConversation(convKey)
    if (suffix.length === 0) return { phase: conversation.phase, seen: [], pending: {} }
    if (suffix[0] === "turns") return this.deployment.turnList(conversation)
    return { ok: true }
  }
}