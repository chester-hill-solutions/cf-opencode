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
import { asApiKeysDatabase, authenticateApiKey, parseApiKeyToken, type ApiKeyPrincipal, type ApiKeyRecord } from "./api-keys"
import { bearerAuthorized, bytesToHex, constantTimeEqual } from "./control-auth"
import type { Env } from "./env"
import { parseObjectJson } from "./http-json"
import { parseConversationKey, validTenantID, type AgentRef, type TenancyDatabase } from "./tenancy"
import { agentSettingsName } from "./vault"

/** Absolute session lifetime in milliseconds. */
export const SESSION_ABSOLUTE_MS = SESSION_ABSOLUTE_SECONDS * 1000
/** Idle window in milliseconds. */
export const SESSION_IDLE_MS = SESSION_IDLE_SECONDS * 1000

// ── Small validators ──────────────────────────────────────────────

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function matching(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined
}

function tenantIDValue(value: unknown): string | undefined {
  return typeof value === "string" && validTenantID(value) ? value : undefined
}

function timestampValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

// ── Tenant binding records ─────────────────────────────────────────

/** Storage prefix in a tenant default agent's Settings DO. */
export const AUTH_BINDING_PREFIX = "auth-binding:"
const AUTH_BINDING_PATH = "/auth-binding/"

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const USER_ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,256}$/
const SLACK_TEAM_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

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

function slackTeamValue(value: unknown): string | null | undefined {
  if (value === null) return null
  return matching(value, SLACK_TEAM_PATTERN)
}

function revokedAtValue(value: unknown): number | null | undefined {
  if (value === null) return null
  return timestampValue(value)
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** Validate a stored binding; malformed records are treated as absent. */
export function parseAuthBinding(value: unknown): AuthBinding | null {
  const record = objectRecord(value)
  if (!record) return null
  const sessionID = matching(record.sessionID, SESSION_ID_PATTERN)
  const tenantID = tenantIDValue(record.tenantID)
  const agentID = tenantIDValue(record.agentID)
  const slackTeamID = slackTeamValue(record.slackTeamID)
  const userID = matching(record.userID, USER_ID_PATTERN)
  const createdAt = timestampValue(record.createdAt)
  const revokedAt = revokedAtValue(record.revokedAt)
  if (!sessionID || !tenantID) return null
  if (!agentID || slackTeamID === undefined) return null
  if (!userID || !createdAt) return null
  if (revokedAt === undefined) return null
  return { sessionID, tenantID, agentID, slackTeamID, userID, createdAt, revokedAt }
}

function slackTeamInput(value: unknown, existing: AuthBinding | null): string | null | undefined {
  return value === undefined ? existing?.slackTeamID ?? null : slackTeamValue(value)
}

function revokedAtInput(value: unknown, existing: AuthBinding | null): number | null | undefined {
  return value === undefined ? existing?.revokedAt ?? null : revokedAtValue(value)
}

function bindingInput(
  sessionID: string,
  value: Record<string, unknown>,
  existing: AuthBinding | null,
): AuthBinding | null {
  const tenantID = tenantIDValue(value.tenantID)
  const agentID = tenantIDValue(value.agentID)
  const userID = matching(value.userID, USER_ID_PATTERN)
  if (!tenantID || !agentID || !userID) return null
  const slackTeamID = slackTeamInput(value.slackTeamID, existing)
  const revokedAt = revokedAtInput(value.revokedAt, existing)
  if (slackTeamID === undefined || revokedAt === undefined) return null
  return {
    sessionID,
    tenantID,
    agentID,
    slackTeamID,
    userID,
    createdAt: existing?.createdAt ?? Date.now(),
    revokedAt,
  }
}

interface BindingTarget {
  sessionID: string
  action?: "revoke"
}

function invalidBindingPath(): Response {
  return Response.json({ error: "not found" }, { status: 404 })
}

/** Decode /auth-binding/:sessionID[/revoke], or undefined for another path. */
function bindingTarget(url: URL): BindingTarget | Response | undefined {
  if (!url.pathname.startsWith(AUTH_BINDING_PATH)) return undefined
  const [rawID, action, extra] = url.pathname.slice(AUTH_BINDING_PATH.length).split("/")
  if (!rawID || extra !== undefined || (action !== undefined && action !== "revoke")) {
    return invalidBindingPath()
  }
  let sessionID: string
  try {
    sessionID = decodeURIComponent(rawID)
  } catch {
    return Response.json({ error: "invalid session id" }, { status: 400 })
  }
  if (!SESSION_ID_PATTERN.test(sessionID)) return Response.json({ error: "invalid session id" }, { status: 400 })
  return action === "revoke" ? { sessionID, action } : { sessionID }
}

async function revokeBindingRoute(
  storage: DurableObjectStorage,
  request: Request,
  sessionID: string,
): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "POST" } })
  }
  const key = `${AUTH_BINDING_PREFIX}${sessionID}`
  const existing = parseAuthBinding(await storage.get<unknown>(key))
  if (!existing) return Response.json({ error: "not found" }, { status: 404 })
  const revoked: AuthBinding = { ...existing, revokedAt: existing.revokedAt ?? Date.now() }
  await storage.put(key, revoked)
  return Response.json({ binding: revoked })
}

async function readWriteBindingRoute(
  storage: DurableObjectStorage,
  request: Request,
  sessionID: string,
): Promise<Response> {
  const key = `${AUTH_BINDING_PREFIX}${sessionID}`
  if (request.method === "GET") {
    const binding = parseAuthBinding(await storage.get<unknown>(key))
    return binding
      ? Response.json({ binding })
      : Response.json({ error: "not found" }, { status: 404 })
  }
  if (request.method === "PUT") {
    const parsed = await parseObjectJson(request)
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
    const binding = bindingInput(sessionID, parsed.value, parseAuthBinding(await storage.get<unknown>(key)))
    if (!binding) return Response.json({ error: "invalid binding" }, { status: 400 })
    await storage.put(key, binding)
    return Response.json({ binding })
  }
  return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "GET, PUT" } })
}

/**
 * Settings DO route for the binding record:
 *   GET    /auth-binding/:sessionID
 *   PUT    /auth-binding/:sessionID
 *   POST   /auth-binding/:sessionID/revoke
 * Returns undefined for any other path so Settings keeps its own table.
 */
export async function authBindingRoute(
  storage: DurableObjectStorage,
  request: Request,
  url: URL,
): Promise<Response | undefined> {
  const target = bindingTarget(url)
  if (target === undefined) return undefined
  if (target instanceof Response) return target
  return target.action === "revoke"
    ? revokeBindingRoute(storage, request, target.sessionID)
    : readWriteBindingRoute(storage, request, target.sessionID)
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
  if (!SESSION_ID_PATTERN.test(sessionID)) return null
  const response = await env.SETTINGS.getByName(agentSettingsName(agent)).fetch(
    `https://settings${AUTH_BINDING_PATH}${encodeURIComponent(sessionID)}`,
  )
  if (!response.ok) return null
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
  if (!env.TENANCY || !SESSION_ID_PATTERN.test(session.id)) return null
  const tenants = await tenantsOwnedBy(env.TENANCY, session.userId)
  if (tenants.length !== 1) return null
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
  return candidates.find((candidate) => candidate !== null) ?? null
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
  const id = matching(session.id, SESSION_ID_PATTERN)
  const userID = matching(user.id, USER_ID_PATTERN)
  const email = nonEmptyString(user.email)
  if (!id || !userID || !email) return undefined
  return {
    id,
    userID,
    email,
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
  if (session.expiresAt !== undefined && now >= session.expiresAt) return "expired"
  if (session.createdAt !== undefined && now - session.createdAt >= SESSION_ABSOLUTE_MS) return "absolute"
  if (session.updatedAt !== undefined && now - session.updatedAt >= SESSION_IDLE_MS) return "idle"
  return undefined
}

// ── CSRF ──────────────────────────────────────────────────────────

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message))
  return bytesToHex(new Uint8Array(signature))
}

/** Session-derived CSRF token: HMAC-SHA256(secret, "csrf:" + session id). */
export function sessionCSRFToken(secret: string, sessionID: string, scope = "initial"): Promise<string> {
  return hmacHex(secret, scope === "initial" ? `csrf:${sessionID}` : "csrf-agent:" + JSON.stringify([sessionID, scope]))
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

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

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

const deny = (status: number, error: string, code?: string): Response =>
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
  if (!token) return { ok: false, response: deny(401, "unauthorized") }
  if (env.OPERATOR_TOKEN && bearerAuthorized(authorization, env.OPERATOR_TOKEN)) {
    return { ok: true, actor: { kind: "operator" } }
  }
  if (!parseApiKeyToken(token)) {
    return { ok: false, response: deny(401, "invalid API key", API_KEY_FAILURE_CODE) }
  }
  if (!env.TENANCY) {
    return { ok: false, response: deny(503, "tenant API keys are unavailable", "api_keys_unavailable") }
  }
  try {
    const result = await authenticateApiKey(asApiKeysDatabase(env.TENANCY), token)
    if (!result.ok) {
      return { ok: false, response: deny(401, "invalid API key", result.reason) }
    }
    return { ok: true, actor: { kind: "apiKey", apiKey: result.key, principal: result.principal, token } }
  } catch {
    return { ok: false, response: deny(503, "tenant API keys are unavailable", "api_keys_unavailable") }
  }
}

/** Authenticate only the bearer token for a tenant API-key route (used by /mcp). */
export async function authenticateApiKeyBearer(
  request: Request,
  env: Pick<Env, "OPERATOR_TOKEN" | "TENANCY">,
): Promise<AuthOutcome> {
  const authorization = request.headers.get("authorization")
  if (!authorization) return { ok: false, response: deny(401, "unauthorized") }
  const outcome = await bearerOutcome(authorization, env)
  if (!outcome.ok) return outcome
  if (outcome.actor.kind !== "apiKey") {
    return { ok: false, response: Response.json({ error: "operator token is not allowed on tenant routes", code: "operator_token_not_allowed" }, { status: 403, headers: { "cache-control": "private, no-store" } }) }
  }
  return outcome
}

async function csrfFailure(request: Request, env: ApiAuthEnv, sessionID: string): Promise<Response | undefined> {
  if (!isTrustedAuthOrigin(env, request.headers.get("origin"))) {
    return deny(403, "cross-origin request refused")
  }
  if (!env.BETTER_AUTH_SECRET) return deny(503, "auth secret is not configured")
  const presented = request.headers.get("x-csrf-token") ?? ""
  const expected = await sessionCSRFToken(env.BETTER_AUTH_SECRET, sessionID, request.headers.get("x-aboiteau-agent-scope") ?? "initial")
  return constantTimeEqual(presented, expected) ? undefined : deny(403, "invalid csrf token")
}

type ResolvedBinding = Awaited<ReturnType<typeof resolveSessionBinding>>

async function safeResolveBinding(
  env: Pick<AuthEnv, "TENANCY" | "SETTINGS">,
  session: BrowserSession,
): Promise<{ resolved: ResolvedBinding } | { response: Response }> {
  try {
    return { resolved: await resolveSessionBinding(env, session.userID, session.id) }
  } catch {
    // The binding store is the revocation surface: unavailable means closed.
    return { response: deny(503, "session binding is unavailable") }
  }
}

function checkBinding(
  resolved: ResolvedBinding,
  session: BrowserSession,
  tenantID: string | undefined,
): { binding: AuthBinding | null } | { response: Response } {
  if (resolved?.binding.revokedAt) return { response: deny(401, "session revoked") }
  if (resolved && resolved.binding.userID !== session.userID) {
    return { response: deny(403, "session binding user mismatch") }
  }
  if (tenantID === undefined) return { binding: resolved?.binding ?? null }
  if (!resolved) return { response: deny(403, "session is not bound to a tenant") }
  if (resolved.binding.tenantID !== tenantID) {
    return { response: deny(403, "session is bound to another tenant") }
  }
  return { binding: resolved.binding }
}

async function bindingOutcome(
  env: Pick<AuthEnv, "TENANCY" | "SETTINGS">,
  session: BrowserSession,
  tenantID: string | undefined,
): Promise<{ binding: AuthBinding | null } | { response: Response }> {
  const resolved = await safeResolveBinding(env, session)
  if ("response" in resolved) return resolved
  return checkBinding(resolved.resolved, session, tenantID)
}

type SessionAuth =
  | { ok: true; session: BrowserSession; binding: AuthBinding | null; headers: Headers }
  | { ok: false; response: Response }

async function authenticateSession(
  request: Request,
  env: ApiAuthEnv,
  tenantID: string | undefined,
): Promise<SessionAuth> {
  if (!hasSessionCookie(request)) return { ok: false, response: deny(401, "unauthorized") }
  let read: SessionRead | undefined
  try {
    read = await readBrowserSession(env, request)
  } catch (error) {
    if (error instanceof AuthConfigError) return { ok: false, response: deny(503, "auth is not configured") }
    // The session store is part of the revocation surface: D1 errors and
    // timeouts close browser access instead of escaping as an unhandled error.
    return { ok: false, response: deny(503, "session store is unavailable") }
  }
  if (!read) return { ok: false, response: deny(401, "unauthorized") }
  const issue = sessionWindowIssue(read.session)
  if (issue) return { ok: false, response: deny(401, `session ${issue}`) }
  const bound = await bindingOutcome(env, read.session, tenantID)
  if ("response" in bound) return { ok: false, response: bound.response }
  if (!SAFE_METHODS.has(request.method.toUpperCase())) {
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
  if (authorization) return bearerOutcome(authorization, env)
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
  if (parts[0] !== "api") return undefined
  if (parts[1] === "tenants") return tenantSegment(parts[2]) ?? queryTenant(url)
  if (parts[1] === "conversations") return conversationTenantID(parts[2]) ?? queryTenant(url)
  return queryTenant(url)
}
