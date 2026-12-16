/** Real browser-session fixture over the product email/password auth routes. */
import type { D1Like } from "./d1"

export interface BrowserSessionHandle {
  sessionID: string
  csrfToken: string
  cookie: string
  origin: string
  agentScope: string
  revoke(): Promise<void>
}

export interface BrowserSessionSeam {
  login(input: { tenantID: string; agentID: string; runID: string }): Promise<BrowserSessionHandle>
}

interface AuthResponse {
  status: number
  setCookies: string[]
  json?: unknown
}

function cookiePairs(setCookies: readonly string[]): string {
  return setCookies.map(value => value.split(";")[0]?.trim() ?? "").filter(Boolean).join("; ")
}

async function authRequest(baseUrl: string, path: string, body: unknown, cookie?: string): Promise<AuthResponse> {
  const headers: Record<string, string> = { "content-type": "application/json", origin: baseUrl }
  if (cookie) headers.cookie = cookie
  const response = await fetch(baseUrl + path, {
    method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  })
  const text = await response.text()
  let json: unknown
  try { json = text ? JSON.parse(text) : undefined } catch { json = undefined }
  const setCookies = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : (response.headers.get("set-cookie") ? [response.headers.get("set-cookie") as string] : [])
  return { status: response.status, setCookies, ...(json === undefined ? {} : { json }) }
}

function randomToken(bytes = 24): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), value => value.toString(16).padStart(2, "0")).join("")
}

interface SessionContext {
  sessionID: string
  csrfToken: string
  agentScope: string
  bindingTenant?: string
  bindingAgentID?: string
}

interface SessionContextBody {
  session?: { id?: unknown }
  csrfToken?: unknown
  agentScope?: unknown
  binding?: { tenantID?: unknown; agentID?: unknown } | null
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function parseSessionContext(body: SessionContextBody): SessionContext | undefined {
  const sessionID = optionalString(body.session?.id)
  const csrfToken = optionalString(body.csrfToken)
  if (!sessionID || !csrfToken) return undefined
  const bindingTenant = optionalString(body.binding?.tenantID)
  const bindingAgentID = optionalString(body.binding?.agentID)
  return {
    sessionID, csrfToken,
    agentScope: optionalString(body.agentScope) ?? "initial",
    ...(bindingTenant ? { bindingTenant } : {}),
    ...(bindingAgentID ? { bindingAgentID } : {}),
  }
}

async function sessionContext(baseUrl: string, cookie: string): Promise<SessionContext> {
  const response = await fetch(baseUrl + "/api/session", {
    headers: { cookie }, signal: AbortSignal.timeout(30_000),
  })
  if (response.status !== 200) throw new Error(`browser_session_http_${response.status}`)
  const context = parseSessionContext(await response.json() as SessionContextBody)
  if (!context) throw new Error("browser_session_context_invalid")
  return context
}

async function removePersonalTenants(db: D1Like, userID: string): Promise<void> {
  const owned = await db.prepare("SELECT id FROM tenants WHERE owner_user_id = ?1").bind(userID).all<{ id: string }>()
  for (const row of owned.results) {
    await db.prepare("DELETE FROM agents WHERE tenant_id = ?1").bind(row.id).run()
    await db.prepare("DELETE FROM tenants WHERE id = ?1").bind(row.id).run()
  }
  const remaining = await db.prepare("SELECT id FROM tenants WHERE owner_user_id = ?1").bind(userID).all<{ id: string }>()
  if (remaining.results.length > 0) throw new Error("browser_personal_tenant_cleanup_failed")
}

async function prepareFixtureOwner(input: {
  baseUrl: string; db: D1Like; tenantID: string; agentID: string; runID: string
}): Promise<{ email: string; password: string }> {
  const email = `g1q-${input.runID}-${randomToken(6)}@staging.invalid`.toLowerCase()
  const password = `G1q!${randomToken(24)}aA`
  const signup = await authRequest(input.baseUrl, "/api/auth/sign-up/email", { email, password, name: "G1 Qualification Owner" })
  if (signup.status !== 200) throw new Error(`browser_signup_http_${signup.status}`)
  const user = await input.db.prepare('SELECT id FROM "user" WHERE email = ?1').bind(email).first<{ id: string }>()
  if (!user?.id) throw new Error("browser_signup_user_missing")
  await input.db.prepare('UPDATE "user" SET email_verified = 1 WHERE id = ?1').bind(user.id).run()
  // The signup hook provisions a personal tenant. Remove it so the synthetic
  // owner binds unambiguously to the existing fixture tenant instead.
  await removePersonalTenants(input.db, user.id)
  const agent = await input.db.prepare("SELECT id FROM agents WHERE id = ?1 AND tenant_id = ?2")
    .bind(input.agentID, input.tenantID).first<{ id: string }>()
  if (!agent?.id) throw new Error("browser_fixture_agent_missing")
  // The product binds a new session to the tenant's oldest agent. Make the
  // requested fixture agent deterministically oldest on this disposable target.
  await input.db.prepare("UPDATE agents SET created_at = 0 WHERE id = ?1 AND tenant_id = ?2")
    .bind(input.agentID, input.tenantID).run()
  await input.db.prepare("UPDATE tenants SET owner_user_id = ?1 WHERE id = ?2").bind(user.id, input.tenantID).run()
  return { email, password }
}

/** Create/verify a synthetic owner account, attach it to the fixture tenant, sign in and sign out through Better Auth. */
export function createDeployedBrowserSession(input: { baseUrl: string; db: D1Like }): BrowserSessionSeam {
  const baseUrl = new URL(input.baseUrl).origin
  return {
    async login({ tenantID, agentID, runID }) {
      const { email, password } = await prepareFixtureOwner({
        baseUrl, db: input.db, tenantID, agentID, runID,
      })
      const signin = await authRequest(baseUrl, "/api/auth/sign-in/email", { email, password })
      if (signin.status !== 200) throw new Error(`browser_signin_http_${signin.status}`)
      const cookie = cookiePairs(signin.setCookies)
      if (!cookie) throw new Error("browser_signin_no_cookie")
      const context = await sessionContext(baseUrl, cookie)
      if (context.bindingTenant !== tenantID) throw new Error("browser_binding_tenant_mismatch")
      if (context.bindingAgentID !== undefined && context.bindingAgentID !== agentID) {
        throw new Error("browser_binding_agent_mismatch")
      }
      return {
        sessionID: context.sessionID,
        csrfToken: context.csrfToken,
        cookie,
        origin: baseUrl,
        agentScope: context.agentScope,
        revoke: async () => {
          const signedOut = await authRequest(baseUrl, "/api/auth/sign-out", {}, cookie)
          if (signedOut.status !== 200 && signedOut.status !== 204) {
            throw new Error(`browser_signout_http_${signedOut.status}`)
          }
        },
      }
    },
  }
}
