/** Real browser-session fixture over the product email/password auth routes. */
import type { D1Like } from "./d1"

export interface BrowserSessionHandle {
  sessionID: string
  csrfToken: string
  cookie: string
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

async function sessionContext(baseUrl: string, cookie: string): Promise<{ sessionID: string; csrfToken: string; bindingTenant?: string }> {
  const response = await fetch(baseUrl + "/api/session", {
    headers: { cookie }, signal: AbortSignal.timeout(30_000),
  })
  if (response.status !== 200) throw new Error(`browser_session_http_${response.status}`)
  const body = await response.json() as {
    session?: { id?: unknown }; csrfToken?: unknown; binding?: { tenantID?: unknown } | null
  }
  if (typeof body.session?.id !== "string" || typeof body.csrfToken !== "string") {
    throw new Error("browser_session_context_invalid")
  }
  const bindingTenant = typeof body.binding?.tenantID === "string" ? body.binding.tenantID : undefined
  return { sessionID: body.session.id, csrfToken: body.csrfToken, ...(bindingTenant ? { bindingTenant } : {}) }
}

/** Create/verify a synthetic owner account, attach it to the fixture tenant, sign in and sign out through Better Auth. */
export function createDeployedBrowserSession(input: { baseUrl: string; db: D1Like }): BrowserSessionSeam {
  return {
    async login({ tenantID, runID }) {
      const email = `g1q-${runID}-${randomToken(6)}@staging.invalid`.toLowerCase()
      const password = `G1q!${randomToken(24)}aA`
      const signup = await authRequest(input.baseUrl, "/api/auth/sign-up/email", { email, password, name: "G1 Qualification Owner" })
      if (signup.status !== 200) throw new Error(`browser_signup_http_${signup.status}`)
      const user = await input.db.prepare("SELECT id FROM user WHERE email = ?1").bind(email).first<{ id: string }>()
      if (!user?.id) throw new Error("browser_signup_user_missing")
      await input.db.prepare("UPDATE user SET email_verified = 1 WHERE id = ?1").bind(user.id).run()
      // The signup hook provisions a personal tenant. Remove it so the synthetic
      // owner binds unambiguously to the existing fixture tenant instead.
      const owned = await input.db.prepare("SELECT id FROM tenants WHERE owner_user_id = ?1").bind(user.id).all<{ id: string }>()
      for (const row of owned.results) {
        await input.db.prepare("DELETE FROM agents WHERE tenant_id = ?1").bind(row.id).run()
        await input.db.prepare("DELETE FROM tenants WHERE id = ?1").bind(row.id).run()
      }
      await input.db.prepare("UPDATE tenants SET owner_user_id = ?1 WHERE id = ?2").bind(user.id, tenantID).run()
      const signin = await authRequest(input.baseUrl, "/api/auth/sign-in/email", { email, password })
      if (signin.status !== 200) throw new Error(`browser_signin_http_${signin.status}`)
      const cookie = cookiePairs(signin.setCookies)
      if (!cookie) throw new Error("browser_signin_no_cookie")
      const context = await sessionContext(input.baseUrl, cookie)
      if (context.bindingTenant !== tenantID) throw new Error("browser_binding_tenant_mismatch")
      return {
        sessionID: context.sessionID,
        csrfToken: context.csrfToken,
        cookie,
        revoke: async () => {
          const signedOut = await authRequest(input.baseUrl, "/api/auth/sign-out", {}, cookie)
          if (signedOut.status !== 200 && signedOut.status !== 204) {
            throw new Error(`browser_signout_http_${signedOut.status}`)
          }
        },
      }
    },
  }
}
