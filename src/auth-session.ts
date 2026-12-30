/**
 * Browser sessions, tenant bindings and the CSRF gate.
 *
 * One request is authorized exactly one way:
 * - the operator bearer (provisioning, health, global/operator routes) is
 *   checked against OPERATOR_TOKEN and never touches cookies;
 * - a tenant API bearer is resolved as a hashed, revocable D1 key
 *   (ska_v1_<kid>_<secret>) on every request, with no positive auth cache;
 * - otherwise the Better Auth session cookie is read, its idle/absolute
 *   window is enforced, and the session must still be bound to the tenant the
 *   request addresses (the binding lives in that tenant's default-agent
 *   Settings DO, so revocation is one durable record, not a token list).
 *
 * Non-GET requests authenticated by cookie additionally require a trusted
 * Origin and a session-derived CSRF token. The token is an HMAC of the
 * session id, so it cannot be guessed from another session and is never
 * stored client-side by this server.
 */

import { AuthConfigError } from "@chester-hill-solutions/auth"
import { mergeSetCookieHeaders } from "@chester-hill-solutions/auth/cookies"
import {
  SESSION_ABSOLUTE_SECONDS,
  SESSION_IDLE_SECONDS,
  createAuth,
  hasSessionCookie,
  isTrustedAuthOrigin,
  type AuthEnv,
} from "./auth"
import { Buffer } from "node:buffer"
import { timingSafeEqual } from "node:crypto"
import { authSession as policy, type AuthFailure } from "./blood/api-auth-session"
import { asApiKeysDatabase, authenticateApiKey, parseApiKeyToken, type ApiKeyPrincipal, type ApiKeyRecord } from "./api-keys"
import { hmacSha256Hex } from "./control-auth"
import type { Env } from "./env"
import { parseObjectJson } from "./http-json"
import { parseConversationKey, validTenantID, type AgentRef, type TenancyDatabase } from "./tenancy"
import { agentSettingsName } from "./vault"

/** Absolute session lifetime in milliseconds. */
export const SESSION_ABSOLUTE_MS = SESSION_ABSOLUTE_SECONDS * 1000
/** Idle window in milliseconds. */
export const SESSION_IDLE_MS = SESSION_IDLE_SECONDS * 1000

// ── Tenant binding records ─────────────────────────────────────────

/** Storage prefix in a tenant default agent's Settings DO. */
export const AUTH_BINDING_PREFIX = "auth-binding:"
const AUTH_BINDING_PATH = "/auth-binding/"

/** One session bound to a tenant/agent/Slack team. Revocation is a field. */
export interface AuthBinding {
  sessionID: string
  tenantID: string
  agentID: string
  slackTeamID: string | null
  userID: string
  createdAt: number
  revokedAt: number | null
}

/** Validate a stored binding; malformed records are treated as absent. */
export function parseAuthBinding(value: unknown): AuthBinding | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const { sessionID, tenantID, agentID, slackTeamID, userID, createdAt, revokedAt } = value as Record<string, unknown>
  const record = { sessionID, tenantID, agentID, slackTeamID, userID, createdAt, revokedAt }
  return policy.binding(record, false) ? record as AuthBinding : null
}

function bindingInput(sessionID: string, value: Record<string, unknown>, existing: AuthBinding | null): AuthBinding | null {
  const { tenantID, agentID, userID, slackTeamID, revokedAt } = value
  if (!policy.binding({ sessionID, tenantID, agentID, userID, slackTeamID, revokedAt }, true)) return null
  const inherit = policy.inherit(Boolean(existing), slackTeamID === undefined, revokedAt === undefined)
  return {
    sessionID, tenantID, agentID,
    slackTeamID: inherit.team ? existing?.slackTeamID : slackTeamID ?? null,
    userID,
    createdAt: inherit.created ? existing?.createdAt : Date.now(),
    revokedAt: inherit.revoked ? existing?.revokedAt : revokedAt ?? null,
  } as AuthBinding
}

function deny(reason: AuthFailure): Response {
  const { status, error, allow } = policy.errors[reason]
  return Response.json({ error }, { status, headers: { "cache-control": "private, no-store", ...(allow ? { allow } : {}) } })
}

async function putBinding(storage: DurableObjectStorage, key: string, request: Request, sessionID: string): Promise<Response> {
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
  const binding = bindingInput(sessionID, parsed.value, parseAuthBinding(await storage.get<unknown>(key)))
  if (!binding) return deny("invalid")
  await storage.put(key, binding)
  return Response.json({ binding })
}

/** Settings DO binding route. Other paths fall through to Settings. */
export async function authBindingRoute(
  storage: DurableObjectStorage,
  request: Request,
  url: URL,
): Promise<Response | undefined> {
  if (!url.pathname.startsWith(AUTH_BINDING_PATH)) return undefined
  const [rawID = "", action, extra] = url.pathname.slice(AUTH_BINDING_PATH.length).split("/")
  if (!policy.path(rawID, action, extra)) return deny("missing")
  const sessionID = safeDecodeSegment(rawID) ?? ""
  const valid = policy.validID(sessionID)
  const plan = policy.route(valid, action === "revoke", valid ? request.method : "")
  const key = `${AUTH_BINDING_PREFIX}${sessionID}`
  if (plan === "write") return putBinding(storage, key, request, sessionID)
  if (plan !== "read" && plan !== "revoke") return deny(plan)
  return storedBinding(storage, key, plan)
}

async function storedBinding(storage: DurableObjectStorage, key: string, plan: "read" | "revoke"): Promise<Response> {
  const binding = parseAuthBinding(await storage.get<unknown>(key))
  if (!binding) return deny("missing")
  if (plan === "revoke") {
    binding.revokedAt ??= Date.now()
    await storage.put(key, binding)
  }
  return Response.json({ binding })
}

/** Route-table fallback: always a response, so the caller adds no branch. */
export async function authBindingRouteOrDefault(
  storage: DurableObjectStorage,
  request: Request,
  url: URL,
  fallback: Response,
): Promise<Response> {
  return (await authBindingRoute(storage, request, url)) ?? fallback
}

/** Read one binding from an agent's Settings DO; absent or malformed is null. */
export async function readAuthBinding(
  env: Pick<AuthEnv, "SETTINGS">,
  agent: AgentRef,
  sessionID: string,
): Promise<AuthBinding | null> {
  if (!policy.validID(sessionID)) return null
  const response = await env.SETTINGS.getByName(agentSettingsName(agent)).fetch(
    `https://settings${AUTH_BINDING_PATH}${encodeURIComponent(sessionID)}`,
  )
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    return null
  }
  const body = (await response.json()) as { binding?: unknown }
  return parseAuthBinding(body.binding)
}

/** Write one binding into an agent's Settings DO. */
export async function writeAuthBinding(
  env: Pick<AuthEnv, "SETTINGS">,
  input: Pick<AuthBinding, "sessionID" | "tenantID" | "agentID" | "userID"> & {
    slackTeamID?: string | null
    revokedAt?: number | null
  },
): Promise<AuthBinding | null> {
  const response = await env.SETTINGS.getByName(
    agentSettingsName({ tenantID: input.tenantID, agentID: input.agentID }),
  ).fetch(`https://settings${AUTH_BINDING_PATH}${encodeURIComponent(input.sessionID)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  })
  if (!response.ok) return null
  const body = (await response.json()) as { binding?: unknown }
  return parseAuthBinding(body.binding)
}

/** Mark one binding revoked; the record stays for audit. */
export async function revokeAuthBinding(
  env: Pick<AuthEnv, "SETTINGS">,
  agent: AgentRef,
  sessionID: string,
): Promise<AuthBinding | null> {
  const response = await env.SETTINGS.getByName(agentSettingsName(agent)).fetch(
    `https://settings${AUTH_BINDING_PATH}${encodeURIComponent(sessionID)}/revoke`,
    { method: "POST" },
  )
  if (!response.ok) return null
  const body = (await response.json()) as { binding?: unknown }
  return parseAuthBinding(body.binding)
}

// ── D1 identity lookups ────────────────────────────────────────────

export interface AuthTenantRow {
  id: string
  slack_team_id: string | null
}

/** Tenants owned by one CHS user, oldest first. */
export async function tenantsOwnedBy(db: TenancyDatabase, userID: string): Promise<AuthTenantRow[]> {
  const { results } = await db
    .prepare("SELECT id, slack_team_id FROM tenants WHERE owner_user_id = ?1 ORDER BY created_at, id")
    .bind(userID)
    .all<AuthTenantRow>()
  return results
}

/**
 * The tenant's default agent: the one literally named `default` when it
 * exists, otherwise the oldest agent. Null when the tenant has none.
 */
export async function defaultAgentID(db: TenancyDatabase, tenantID: string): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT id FROM agents WHERE tenant_id = ?1
        ORDER BY CASE WHEN id = 'default' THEN 0 ELSE 1 END, created_at, id LIMIT 1`,
    )
    .bind(tenantID)
    .first<{ id: string }>()
  return row?.id ?? null
}

/**
 * Record the binding for a freshly created session: exactly one owned tenant
 * and one default agent make it unambiguous. More than one tenant needs an
 * explicit choice, so nothing is written (and tenant routes stay closed).
 */
export async function ensureSessionBinding(
  env: AuthEnv,
  session: { id: string; userId: string },
): Promise<AuthBinding | null> {
  if (!env.TENANCY || !policy.validID(session.id)) return null
  const tenants = await tenantsOwnedBy(env.TENANCY, session.userId)
  if (!policy.owner(tenants.length)) return null
  const tenant = tenants[0]
  if (!tenant) return null
  const agentID = await defaultAgentID(env.TENANCY, tenant.id)
  if (!agentID) return null
  const existing = await readAuthBinding(env, { tenantID: tenant.id, agentID }, session.id)
  if (existing) return existing
  return writeAuthBinding(env, {
    sessionID: session.id,
    tenantID: tenant.id,
    agentID,
    slackTeamID: tenant.slack_team_id,
    userID: session.userId,
  })
}

async function bindingForTenant(
  db: TenancyDatabase,
  env: Pick<AuthEnv, "SETTINGS">,
  tenantID: string,
  sessionID: string,
): Promise<{ binding: AuthBinding; agent: AgentRef } | null> {
  const agentID = await defaultAgentID(db, tenantID)
  if (!agentID) return null
  const agent: AgentRef = { tenantID, agentID }
  const binding = await readAuthBinding(env, agent, sessionID)
  return binding ? { binding, agent } : null
}

/** Find a session's binding across the user's tenants. */
export async function resolveSessionBinding(
  env: Pick<AuthEnv, "TENANCY" | "SETTINGS">,
  userID: string,
  sessionID: string,
): Promise<{ binding: AuthBinding; agent: AgentRef } | null> {
  if (!env.TENANCY) return null
  const tenants = await tenantsOwnedBy(env.TENANCY, userID)
  // Tenants are independent; first in tenant order wins.
  const candidates = await Promise.all(
    tenants.map((tenant) => bindingForTenant(env.TENANCY as TenancyDatabase, env, tenant.id, sessionID)),
  )
  return policy.first(candidates)
}

// ── Browser session ───────────────────────────────────────────────

export interface BrowserSession {
  id: string
  userID: string
  email: string
  createdAt?: number
  updatedAt?: number
  expiresAt?: number
}

export interface SessionRead {
  session: BrowserSession
  /** Pending Set-Cookie values from a refreshed session. */
  headers: Headers
}

function epochMs(value: unknown): number | undefined {
  if (value instanceof Date) return value.getTime()
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

interface AuthPayload {
  session?: Record<string, unknown> | null
  user?: Record<string, unknown> | null
}

function parseAuthResult(result: unknown): { payload: AuthPayload | null; headers: Headers } {
  const record = result && typeof result === "object" ? (result as Record<string, unknown>) : {}
  const headers = new Headers()
  if (record.headers instanceof Headers) mergeSetCookieHeaders(headers, record.headers)
  return { payload: (record.response ?? result) as AuthPayload | null, headers }
}

/**
 * Read the Better Auth session from the request cookie. Returns undefined
 * for no/expired/malformed session; pending Set-Cookie headers ride along for
 * the caller to merge into its response.
 */
function sessionFromPayload(payload: AuthPayload | null): BrowserSession | undefined {
  if (!payload) return undefined
  const session = payload.session ?? undefined
  const user = payload.user ?? undefined
  if (!session || !user) return undefined
  const id = session.id
  const userID = user.id
  const email = user.email
  if (!policy.identity(id, userID, email)) return undefined
  return {
    id: id as string,
    userID: userID as string,
    email: email as string,
    createdAt: epochMs(session.createdAt),
    updatedAt: epochMs(session.updatedAt),
    expiresAt: epochMs(session.expiresAt),
  }
}

export async function readBrowserSession(env: AuthEnv, request: Request): Promise<SessionRead | undefined> {
  // A cookie session needs somewhere to store sessions; without D1 there is
  // no browser session to read (bearer auth is unaffected).
  if (!env.TENANCY) return undefined
  const auth = createAuth(env)
  const { payload, headers } = parseAuthResult(
    await auth.api.getSession({ headers: request.headers, returnHeaders: true }),
  )
  const session = sessionFromPayload(payload)
  return session ? { session, headers } : undefined
}

export type SessionWindowIssue = "expired" | "absolute" | "idle"

/**
 * Which session limit is exhausted, if any. Better Auth keeps the idle expiry
 * sliding; this is the place the 8-hour absolute cap is enforced.
 */
export function sessionWindowIssue(
  session: Pick<BrowserSession, "createdAt" | "updatedAt" | "expiresAt">,
  now = Date.now(),
): SessionWindowIssue | undefined {
  return policy.issue(policy.window(now, session, SESSION_ABSOLUTE_MS, SESSION_IDLE_MS))
}

// ── CSRF ──────────────────────────────────────────────────────────

/** Session-derived CSRF token: HMAC-SHA256(secret, "csrf:" + session id). */
export function sessionCSRFToken(secret: string, sessionID: string, scope = "initial"): Promise<string> {
  return hmacSha256Hex(secret, scope === "initial" ? `csrf:${sessionID}` : "csrf-agent:" + JSON.stringify([sessionID, scope]))
}

/** CSRF token for a configured environment; throws without a secret. */
export function sessionCSRFTokenFor(
  env: Pick<AuthEnv, "BETTER_AUTH_SECRET">,
  sessionID: string,
  scope?: string,
): Promise<string> {
  if (!env.BETTER_AUTH_SECRET) throw new Error("BETTER_AUTH_SECRET is required for CSRF tokens")
  return sessionCSRFToken(env.BETTER_AUTH_SECRET, sessionID, scope)
}

// ── Request authorization ─────────────────────────────────────────

export type ApiAuthEnv = AuthEnv & Pick<Env, "OPERATOR_TOKEN">

export type AuthActor =
  | { kind: "operator" }
  | {
      kind: "apiKey"
      apiKey: ApiKeyRecord
      principal: ApiKeyPrincipal
      /** The presented bearer, retained only for live SSE revalidation. Never logged. */
      token: string
    }
  | {
      kind: "session"
      sessionID: string
      userID: string
      email: string
      binding: AuthBinding | null
      /** Refreshed session cookies to merge into the response. */
      setCookieHeaders: Headers
    }

export type AuthOutcome = { ok: true; actor: AuthActor } | { ok: false; response: Response }

// The shared control-auth adapter passes its operands into Wasm. Keep
// credentials on the host and give session policy only the match result.
function equalSecret(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

const authError = (status: number, error: string, code?: string): Response =>
  Response.json({ error, ...(code ? { code } : {}) }, { status, headers: { "cache-control": "private, no-store" } })

const API_KEY_FAILURE_CODE = "invalid_api_key"

/**
 * Resolve one bearer credential. The operator token is returned as an operator
 * actor (route policy then decides whether the route accepts it); a well-formed
 * tenant key is resolved against live D1 state. Missing/unavailable D1 fails
 * closed with 503 and never falls back to any global credential.
 */
export async function bearerOutcome(
  authorization: string,
  env: Pick<Env, "OPERATOR_TOKEN" | "TENANCY">,
): Promise<AuthOutcome> {
  const token = /^Bearer (.+)$/.exec(authorization)?.[1]
  if (!token) return { ok: false, response: authError(401, "unauthorized") }
  if (env.OPERATOR_TOKEN && equalSecret(authorization, `Bearer ${env.OPERATOR_TOKEN}`)) {
    return { ok: true, actor: { kind: "operator" } }
  }
  if (!parseApiKeyToken(token)) {
    return { ok: false, response: authError(401, "invalid API key", API_KEY_FAILURE_CODE) }
  }
  if (!env.TENANCY) {
    return { ok: false, response: authError(503, "tenant API keys are unavailable", "api_keys_unavailable") }
  }
  try {
    const result = await authenticateApiKey(asApiKeysDatabase(env.TENANCY), token)
    if (!result.ok) {
      return { ok: false, response: authError(401, "invalid API key", result.reason) }
    }
    return { ok: true, actor: { kind: "apiKey", apiKey: result.key, principal: result.principal, token } }
  } catch {
    return { ok: false, response: authError(503, "tenant API keys are unavailable", "api_keys_unavailable") }
  }
}

/** Authenticate only the bearer token for a tenant API-key route (used by /mcp). */
export async function authenticateApiKeyBearer(
  request: Request,
  env: Pick<Env, "OPERATOR_TOKEN" | "TENANCY">,
): Promise<AuthOutcome> {
  const authorization = request.headers.get("authorization")
  if (!authorization) return { ok: false, response: authError(401, "unauthorized") }
  const outcome = await bearerOutcome(authorization, env)
  if (!outcome.ok) return outcome
  if (outcome.actor.kind !== "apiKey") {
    return { ok: false, response: Response.json({ error: "operator token is not allowed on tenant routes", code: "operator_token_not_allowed" }, { status: 403, headers: { "cache-control": "private, no-store" } }) }
  }
  return outcome
}

async function csrfFailure(request: Request, env: ApiAuthEnv, sessionID: string): Promise<Response | undefined> {
  const trusted = isTrustedAuthOrigin(env, request.headers.get("origin"))
  if (policy.csrf(trusted) !== "checkSecret") return deny("origin")
  if (policy.csrf(trusted, Number(Boolean(env.BETTER_AUTH_SECRET))) !== "sign") return deny("secret")
  const presented = request.headers.get("x-csrf-token") ?? ""
  const expected = await sessionCSRFToken(env.BETTER_AUTH_SECRET as string, sessionID, request.headers.get("x-aboiteau-agent-scope") ?? "initial")
  return policy.csrf(trusted, 1, Number(equalSecret(presented, expected))) === "allow" ? undefined : deny("csrf")
}

async function bindingOutcome(
  env: Pick<AuthEnv, "TENANCY" | "SETTINGS">,
  session: BrowserSession,
  tenantID: string | undefined,
): Promise<{ binding: AuthBinding | null } | { response: Response }> {
  let binding: AuthBinding | null
  try {
    binding = (await resolveSessionBinding(env, session.userID, session.id))?.binding ?? null
  } catch {
    return { response: deny("unavailable") }
  }
  const plan = policy.bound(binding, session, tenantID)
  return plan === "method" ? { binding } : { response: deny(plan) }
}

type SessionAuth =
  | { ok: true; session: BrowserSession; binding: AuthBinding | null; headers: Headers }
  | { ok: false; response: Response }

async function authenticateSession(
  request: Request,
  env: ApiAuthEnv,
  tenantID: string | undefined,
): Promise<SessionAuth> {
  if (policy.start(false, Number(hasSessionCookie(request))) !== "read") return { ok: false, response: deny("unauthorized") }
  let read: SessionRead | undefined
  let configError = false
  try {
    read = await readBrowserSession(env, request)
  } catch (error) {
    if (!(error instanceof AuthConfigError)) return { ok: false, response: authError(503, "session store is unavailable") }
    configError = true
  }
  const issue = read ? policy.window(Date.now(), read.session, SESSION_ABSOLUTE_MS, SESSION_IDLE_MS) : 0
  const plan = policy.read(configError, Boolean(read), issue)
  if (plan !== "resolve") return { ok: false, response: deny(plan) }
  if (!read) return { ok: false, response: deny("unauthorized") }
  const bound = await bindingOutcome(env, read.session, tenantID)
  if ("response" in bound) return { ok: false, response: bound.response }
  if (!policy.safe(request.method.toUpperCase())) {
    const failure = await csrfFailure(request, env, read.session.id)
    if (failure) return { ok: false, response: failure }
  }
  return { ok: true, session: read.session, binding: bound.binding, headers: read.headers }
}

/**
 * Authorize one API request. `tenantID` is the tenant the request addresses
 * (from the path or query); a session bound elsewhere is refused.
 */
export async function authenticateRequest(
  request: Request,
  env: ApiAuthEnv,
  options: { tenantID?: string } = {},
): Promise<AuthOutcome> {
  const authorization = request.headers.get("authorization")
  const plan = policy.start(Boolean(authorization))
  if (plan === "bearer" && authorization) return bearerOutcome(authorization, env)
  if (plan !== "cookie") return { ok: false, response: deny("unauthorized") }
  const session = await authenticateSession(request, env, options.tenantID)
  if (!session.ok) return session
  return {
    ok: true,
    actor: {
      kind: "session",
      sessionID: session.session.id,
      userID: session.session.userID,
      email: session.session.email,
      binding: session.binding,
      setCookieHeaders: session.headers,
    },
  }
}

/** Merge a session actor's refreshed Set-Cookie values into a response. */
export function withSessionCookies(response: Response, actor: AuthActor): Response {
  if (actor.kind !== "session") return response
  if (actor.setCookieHeaders.get("set-cookie") === null) return response
  const headers = new Headers(response.headers)
  mergeSetCookieHeaders(headers, actor.setCookieHeaders)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function safeDecodeSegment(value: string): string | undefined {
  try {
    return decodeURIComponent(value)
  } catch {
    return undefined
  }
}

function conversationTenantID(segment: string | undefined): string | undefined {
  const key = segment ? safeDecodeSegment(segment) : undefined
  return key ? parseConversationKey(key)?.tenantID : undefined
}

function tenantSegment(segment: string | undefined): string | undefined {
  const decoded = segment ? safeDecodeSegment(segment) : undefined
  return decoded && validTenantID(decoded) ? decoded : undefined
}

function queryTenant(url: URL): string | undefined {
  const value = url.searchParams.get("tenantID")
  return value && validTenantID(value) ? value : undefined
}

/**
 * Tenant a request addresses, for the binding check: /api/tenants/<id>, a
 * namespaced conversation key, or an explicit ?tenantID=.
 */
export function requestTenantID(url: URL): string | undefined {
  const parts = url.pathname.split("/").filter(Boolean)
  const source = policy.source(parts)
  if (source === 0) return undefined
  if (source === 1) return tenantSegment(parts[2]) ?? queryTenant(url)
  if (source === 2) return conversationTenantID(parts[2]) ?? queryTenant(url)
  return queryTenant(url)
}
