import { describe, expect, test } from "bun:test"
import { createDeployedBrowserSession } from "./browser-session"
import type { D1BoundStatementLike, D1Like, D1StatementLike } from "./d1"

interface FakeUser { id: string; email: string; email_verified: number }
interface FakeTenant { id: string; owner_user_id: string | null }
interface FakeAgent { id: string; tenant_id: string; created_at: number }

class BrowserD1 implements D1Like {
  readonly users: FakeUser[] = []
  readonly tenants: FakeTenant[]
  readonly agents: FakeAgent[]

  constructor(tenants: FakeTenant[], agents: FakeAgent[]) {
    this.tenants = tenants.map(item => ({ ...item }))
    this.agents = agents.map(item => ({ ...item }))
  }

  prepare(sql: string): D1StatementLike {
    return { bind: (...values: unknown[]): D1BoundStatementLike => this.bound(sql, values) }
  }

  private bound(sql: string, values: unknown[]): D1BoundStatementLike {
    return {
      run: async () => { this.write(sql, values); return { meta: { changes: 1 } } },
      all: async <T>() => ({ results: this.query(sql, values) as T[] }),
      first: async <T>() => (this.query(sql, values)[0] as T | undefined) ?? null,
    }
  }

  private writeUser(sql: string, values: unknown[]): boolean {
    if (!sql.startsWith('UPDATE "user" SET email_verified')) return false
    const user = this.users.find(item => item.id === values[0])
    if (user) user.email_verified = 1
    return true
  }

  private writeAgents(sql: string, values: unknown[]): boolean {
    if (sql.startsWith("DELETE FROM agents")) {
      this.removeAgentsForTenant(String(values[0]))
      return true
    }
    if (!sql.startsWith("UPDATE agents SET created_at = 0")) return false
    const agent = this.agents.find(item => item.id === values[0] && item.tenant_id === values[1])
    if (agent) agent.created_at = 0
    return true
  }

  private writeTenants(sql: string, values: unknown[]): boolean {
    if (sql.startsWith("UPDATE tenants SET owner_user_id")) {
      const tenant = this.tenants.find(item => item.id === values[1])
      if (tenant) tenant.owner_user_id = String(values[0])
      return true
    }
    if (!sql.startsWith("DELETE FROM tenants")) return false
    const index = this.tenants.findIndex(item => item.id === values[0])
    if (index >= 0) this.tenants.splice(index, 1)
    return true
  }

  private removeAgentsForTenant(tenantID: string): void {
    for (let i = this.agents.length - 1; i >= 0; i -= 1) {
      if (this.agents[i]?.tenant_id === tenantID) this.agents.splice(i, 1)
    }
  }

  private write(sql: string, values: unknown[]): void {
    if (this.writeUser(sql, values)) return
    if (this.writeAgents(sql, values)) return
    this.writeTenants(sql, values)
  }

  private query(sql: string, values: unknown[]): unknown[] {
    if (sql.startsWith('SELECT id FROM "user" WHERE email')) {
      return this.users.filter(item => item.email === values[0])
    }
    if (sql.startsWith("SELECT id FROM tenants WHERE owner_user_id")) {
      return this.tenants.filter(item => item.owner_user_id === values[0])
    }
    if (sql.startsWith("SELECT id FROM agents WHERE id = ?1 AND tenant_id")) {
      return this.agents.filter(item => item.id === values[0] && item.tenant_id === values[1])
    }
    return []
  }
}

interface AuthServer {
  baseUrl: string
  requests: Array<{ path: string; origin: string | null; cookie: string | null }>
  stop(): void
}

interface AuthUser { id: string; password: string }

class FakeAuthBackend {
  readonly requests: Array<{ path: string; origin: string | null; cookie: string | null }> = []
  private readonly users = new Map<string, AuthUser>()
  private signedIn: string | undefined

  constructor(private readonly d1: BrowserD1) {}

  private json(body: unknown, status = 200, headers?: HeadersInit): Response {
    return Response.json(body, { status, headers })
  }

  private signUp(request: Request): Promise<Response> {
    return request.json().then(body => {
      const input = body as { email: string; password: string }
      const id = "u-" + crypto.randomUUID()
      this.users.set(input.email, { id, password: input.password })
      this.d1.users.push({ id, email: input.email, email_verified: 0 })
      const tenantID = "p-" + crypto.randomUUID()
      this.d1.tenants.push({ id: tenantID, owner_user_id: id })
      this.d1.agents.push({ id: tenantID + "-default", tenant_id: tenantID, created_at: 1 })
      return this.json({ pendingVerification: true })
    })
  }

  private signIn(request: Request): Promise<Response> {
    return request.json().then(body => {
      const input = body as { email: string; password: string }
      const user = this.users.get(input.email)
      const row = this.d1.users.find(item => item.email === input.email)
      if (!user || user.password !== input.password || row?.email_verified !== 1) {
        return this.json({ error: "invalid credentials" }, 401)
      }
      this.signedIn = "sess-1"
      return this.json({ user: { id: user.id } }, 200, {
        "set-cookie": "__Secure-aboiteau_session=sess-1; HttpOnly; Secure; SameSite=Lax; Path=/",
      })
    })
  }

  private session(request: Request): Response {
    const cookie = request.headers.get("cookie") ?? ""
    if (!this.signedIn || !cookie.includes("__Secure-aboiteau_session=sess-1")) {
      return this.json({ error: "unauthorized" }, 401)
    }
    const owner = this.d1.tenants.find(item => item.owner_user_id !== null)
    const agent = owner === undefined ? undefined : [...this.d1.agents].filter(item => item.tenant_id === owner.id)
      .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))[0]
    return this.json({
      session: { id: this.signedIn }, csrfToken: "csrf-1", agentScope: "initial",
      binding: owner && agent ? { tenantID: owner.id, agentID: agent.id } : null,
    })
  }

  private signOut(): Response {
    this.signedIn = undefined
    return this.json({ success: true })
  }

  handle(request: Request): Promise<Response> | Response {
    const url = new URL(request.url)
    this.requests.push({ path: url.pathname, origin: request.headers.get("origin"), cookie: request.headers.get("cookie") })
    const routes: Record<string, () => Promise<Response> | Response> = {
      "POST /api/auth/sign-up/email": () => this.signUp(request),
      "POST /api/auth/sign-in/email": () => this.signIn(request),
      "GET /api/session": () => this.session(request),
      "POST /api/auth/sign-out": () => this.signOut(),
    }
    return routes[`${request.method} ${url.pathname}`]?.() ?? this.json({ error: "not found" }, 404)
  }
}

function startAuthServer(d1: BrowserD1): AuthServer {
  const backend = new FakeAuthBackend(d1)
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: request => backend.handle(request),
  })
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    requests: backend.requests,
    stop: () => { server.stop(true) },
  }
}

describe("deployed browser-session fixture", () => {
  test("signs up, binds the requested fixture agent, signs in with real headers and signs out", async () => {
    const d1 = new BrowserD1(
      [{ id: "g1a", owner_user_id: null }],
      [
        { id: "a2", tenant_id: "g1a", created_at: 1 },
        { id: "a1", tenant_id: "g1a", created_at: 2 },
      ],
    )
    const server = startAuthServer(d1)
    try {
      const session = await createDeployedBrowserSession({ baseUrl: `${server.baseUrl}/`, db: d1 }).login({
        tenantID: "g1a", agentID: "a1", runID: "g1q-testrun",
      })
      expect(session.sessionID).toBe("sess-1")
      expect(session.csrfToken).toBe("csrf-1")
      expect(session.origin).toBe(server.baseUrl)
      expect(session.agentScope).toBe("initial")
      expect(session.cookie).toContain("__Secure-aboiteau_session=sess-1")
      expect(d1.users).toHaveLength(1)
      expect(d1.users[0]?.email_verified).toBe(1)
      expect(d1.tenants.map(tenant => tenant.id)).toEqual(["g1a"])
      expect(d1.tenants[0]?.owner_user_id).toBe(d1.users[0]?.id)
      expect(d1.agents.find(agent => agent.id === "a1")?.created_at).toBe(0)
      expect(server.requests.filter(item => item.path.startsWith("/api/auth/")).every(item => item.origin === server.baseUrl)).toBe(true)
      await session.revoke()
      const signOut = server.requests.find(item => item.path === "/api/auth/sign-out")
      expect(signOut?.origin).toBe(server.baseUrl)
      expect(signOut?.cookie).toContain("__Secure-aboiteau_session=sess-1")
    } finally { server.stop() }
  })
})
