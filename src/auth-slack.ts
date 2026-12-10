/**
 * Slack sign-in (OpenID Connect).
 *
 * The whole OAuth flow lives here:
 * - start mints a signed, one-time state nonce and redirects to Slack;
 * - the callback verifies that state, exchanges the code, requires the Slack
 *   team to belong to a tenant, and only then creates a session through the
 *   AUTH-1 Better Auth instance (same session cookie, same tenant binding).
 *
 * Everything is optional. Without SLACK_CLIENT_ID, SLACK_REDIRECT_URI and the
 * vault-held client secret the route stays inert (501) instead of half-working.
 * The client secret is read from the Settings vault by name and is never
 * logged, echoed in a response, or embedded in the state.
 */

import { AuthConfigError } from "@chester-hill-solutions/auth"
import { slack } from "better-auth/social-providers"
import { serialize, type SerializeOptions } from "cookie"
import { createAuth, type AuthHooks } from "./auth"
import { defaultAgentID, writeAuthBinding } from "./auth-session"
import { constantTimeEqual } from "./control-auth"
import type { Env } from "./env"
import { logEvent } from "./log"
import { conversationSettings } from "./vault"

/** Slack sign-in configuration; extra vars are optional so the route is inert without them. */
export interface SlackAuthEnv extends Env {
  /** Slack app client id. A Worker variable, never the secret. */
  SLACK_CLIENT_ID?: string
  /** Exact OAuth redirect URL registered with Slack. */
  SLACK_REDIRECT_URI?: string
  /** Optional comma/space separated redirect URLs accepted beyond the exact one. */
  SLACK_REDIRECT_ALLOWLIST?: string
}

/**
 * Vault key holding the Slack client secret. It lives in the deployment's
 * Settings vault (workspace of the global Settings DO), never in a Worker var.
 */
export const SLACK_CLIENT_SECRET_KEY = "slack.client_secret"

/** Signed state lifetime: long enough for a person to approve, short enough to matter. */
export const SLACK_STATE_TTL_MS = 10 * 60_000

const SLACK_ROUTE = "/api/auth/slack"
const STATE_VERSION = "v1"
const STATE_PURPOSE = "slack-signin"
const MAX_STATE_LENGTH = 4096
/** Browser-bound half of the state: the callback must present the nonce it started with. */
const STATE_COOKIE = "aboiteau_slack_state"
const STATE_COOKIE_PATH = "/api/auth/slack"
const NONCE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/
const SLACK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// ── Configuration ────────────────────────────────────────────────

export interface SlackAuthConfig {
  clientID: string
  redirectURI: string
  redirectAllowlist: readonly string[]
}

/** The trimmed URL when it is absolute https (http only for a localhost dev host). */
function validRedirect(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  try {
    const url = new URL(trimmed)
    if (url.hash) return undefined
    if (url.protocol === "https:") return trimmed
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]"
    return url.protocol === "http:" && local ? trimmed : undefined
  } catch {
    return undefined
  }
}

/** Parse the Slack configuration, or undefined when it is absent or inconsistent. */
export function slackConfig(env: SlackAuthEnv): SlackAuthConfig | undefined {
  const clientID = env.SLACK_CLIENT_ID?.trim()
  const redirectURI = validRedirect(env.SLACK_REDIRECT_URI)
  if (!clientID || !redirectURI) return undefined
  const listed = (env.SLACK_REDIRECT_ALLOWLIST ?? "")
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
  const allowlist = [...new Set(listed.length > 0 ? listed : [redirectURI])]
  // The exact URI must itself be listed, and every entry must be a safe URL.
  if (!allowlist.includes(redirectURI)) return undefined
  return allowlist.every((entry) => validRedirect(entry) !== undefined)
    ? { clientID, redirectURI, redirectAllowlist: allowlist }
    : undefined
}

/** One allowlist decision for an explicitly requested redirect. */
export function allowedRedirect(config: SlackAuthConfig, requested: string): string | undefined {
  const candidate = requested.trim()
  return config.redirectAllowlist.includes(candidate) ? candidate : undefined
}

/**
 * Read the Slack client secret from the deployment vault. Any absent,
 * unreadable or refused record is the same answer: not configured, stay inert.
 *
 * This is a pre-tenant read by necessity: the client secret is Slack app
 * configuration needed to exchange the callback code, and the Slack team -
 * the only thing that can name a tenant and its default agent - is learned
 * from that exchange. `onboarding` is the sanctioned pre-tenant Settings
 * surface (src/vault.ts); once the team resolves, the session binding
 * addresses that tenant's default agent instead.
 */
export async function readSlackClientSecret(env: SlackAuthEnv): Promise<string | undefined> {
  try {
    const response = await conversationSettings(env, "onboarding").fetch("https://settings/secrets/get", {
      method: "POST",
      body: JSON.stringify({ key: SLACK_CLIENT_SECRET_KEY }),
    })
    if (!response.ok) return undefined
    const body = (await response.json()) as { value?: unknown }
    return typeof body.value === "string" && body.value.length > 0 ? body.value : undefined
  } catch {
    return undefined
  }
}

// ── Audit ────────────────────────────────────────────────────────

export type SlackAuditReason =
  | "auth_unavailable"
  | "state_mismatch"
  | "state_missing"
  | "state_malformed"
  | "state_invalid"
  | "state_expired"
  | "state_replayed"
  | "state_unavailable"
  | "redirect_not_allowed"
  | "redirect_mismatch"
  | "provider_error"
  | "code_missing"
  | "exchange_failed"
  | "team_unknown"
  | "email_unverified"
  | "tenancy_unavailable"
  | "session_failed"

/** What is recorded about one Slack sign-in attempt. Never a secret, code or email. */
export type SlackAuditEvent =
  | { event: "auth.slack.refused"; reason: SlackAuditReason; status: number; teamID?: string; tenantID?: string }
  | { event: "auth.slack.signed_in"; teamID: string; tenantID: string }
  | { event: "auth.slack.binding_failed"; teamID: string; tenantID: string }

export type SlackAuditSink = (event: SlackAuditEvent) => void

const defaultAudit: SlackAuditSink = (event) => {
  const { event: name, ...fields } = event
  logEvent(name, fields)
}

// ── State nonce ─────────────────────────────────────────────────

export interface SlackState {
  nonce: string
  expiresAt: number
  redirectURI: string
}

export type SlackStateVerification =
  | { ok: true; state: SlackState }
  | { ok: false; reason: "state_missing" | "state_malformed" | "state_invalid" | "state_expired" }

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")
}

function fromBase64url(text: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return undefined
  try {
    const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4)
    return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0))
  } catch {
    return undefined
  }
}

async function hmacKey(secret: string, usage: Array<"sign" | "verify">): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    usage,
  )
}

async function hmacSign(secret: string, message: string): Promise<Uint8Array> {
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret, ["sign"]), new TextEncoder().encode(message))
  return new Uint8Array(signature)
}

async function hmacVerify(secret: string, message: string, signature: Uint8Array): Promise<boolean> {
  const key = await hmacKey(secret, ["verify"])
  return crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode(message))
}

/** A fresh 256-bit nonce, the replay identity of one sign-in attempt. */
export function slackStateNonce(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)))
}

/**
 * Bind the state to the browser that started the flow. The signed state alone
 * stops tampering and replay, but not login CSRF: without this cookie an
 * attacker could hand a victim a callback URL for the attacker's own Slack
 * identity. The nonce is not a secret; the HttpOnly cookie is the proof that
 * this browser began the attempt.
 */
function stateCookie(secure: boolean, nonce: string): string {
  return [
    `${STATE_COOKIE}=${nonce}`,
    `Path=${STATE_COOKIE_PATH}`,
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(SLACK_STATE_TTL_MS / 1000)}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ")
}

function cookieValue(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=")
    if (key === name) return value.join("=")
  }
  return undefined
}

function secureCookie(env: SlackAuthEnv): boolean {
  try {
    return new URL(env.APP_ORIGIN ?? "").protocol !== "http:"
  } catch {
    return true
  }
}

/** Sign the state with the AUTH-1 session secret; no new secret source. */
export async function signSlackState(secret: string, state: SlackState): Promise<string> {
  const payload = base64url(
    new TextEncoder().encode(JSON.stringify({ v: 1, purpose: STATE_PURPOSE, ...state })),
  )
  const signature = base64url(await hmacSign(secret, `${STATE_VERSION}.${payload}`))
  return `${STATE_VERSION}.${payload}.${signature}`
}

function stateRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  return record.v === 1 && record.purpose === STATE_PURPOSE ? record : undefined
}

function stateNonce(value: unknown): string | undefined {
  return typeof value === "string" && NONCE_PATTERN.test(value) ? value : undefined
}

function stateExpiry(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function parseStatePayload(payload: string): SlackState | undefined {
  const bytes = fromBase64url(payload)
  if (!bytes) return undefined
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return undefined
  }
  const record = stateRecord(value)
  if (!record) return undefined
  const nonce = stateNonce(record.nonce)
  const expiresAt = stateExpiry(record.expiresAt)
  const redirectURI = validRedirect(typeof record.redirectURI === "string" ? record.redirectURI : undefined)
  return nonce && expiresAt && redirectURI ? { nonce, expiresAt, redirectURI } : undefined
}

function splitState(state: string): { payload: string; signature: Uint8Array } | undefined {
  const parts = state.split(".")
  if (parts.length !== 3) return undefined
  const [version, payload, signature] = parts
  if (version !== STATE_VERSION || !payload || !signature) return undefined
  const signatureBytes = fromBase64url(signature)
  return signatureBytes ? { payload, signature: signatureBytes } : undefined
}

/**
 * Verify signature first, then shape, then expiry: an unsigned expiry is
 * never trusted. The caller still has to consume the nonce to refuse replay.
 */
export async function verifySlackState(
  secret: string,
  state: string | null,
  now: number,
): Promise<SlackStateVerification> {
  if (!state) return { ok: false, reason: "state_missing" }
  if (state.length > MAX_STATE_LENGTH) return { ok: false, reason: "state_malformed" }
  const parts = splitState(state)
  if (!parts) return { ok: false, reason: "state_malformed" }
  if (!(await hmacVerify(secret, `${STATE_VERSION}.${parts.payload}`, parts.signature))) {
    return { ok: false, reason: "state_invalid" }
  }
  const parsed = parseStatePayload(parts.payload)
  if (!parsed) return { ok: false, reason: "state_malformed" }
  return now >= parsed.expiresAt ? { ok: false, reason: "state_expired" } : { ok: true, state: parsed }
}

// ── One-time state store ────────────────────────────────────────

type SlackAuthInstance = ReturnType<typeof createAuth>
export type SlackAuthContext = Awaited<SlackAuthInstance["$context"]>

/** One-time state: reserve at start, consume at callback; the first consumer wins. */
export interface SlackStateStore {
  reserve(input: { nonce: string; expiresAt: number }): Promise<boolean>
  consume(nonce: string): Promise<boolean>
}

/** State rows live in the AUTH-1 verification table, keyed by purpose and nonce. */
export function authStateStore(context: SlackAuthContext): SlackStateStore {
  const identifier = (nonce: string) => `${STATE_PURPOSE}:${nonce}`
  return {
    reserve: (input) =>
      context.internalAdapter.reserveVerificationValue({
        identifier: identifier(input.nonce),
        value: "1",
        expiresAt: new Date(input.expiresAt),
      }),
    consume: async (nonce) => (await context.internalAdapter.consumeVerificationValue(identifier(nonce))) !== null,
  }
}

// ── Slack provider ─────────────────────────────────────────────

export interface SlackIdentity {
  teamID: string
  userID: string
  email: string
  emailVerified: boolean
  name: string
}

export interface SlackProvider {
  /** Authorization URL for the configured scopes and redirect. */
  authorizeURL(input: { state: string; redirectURI: string }): Promise<string>
  /** Exchange a code and return the identity, or undefined when Slack refuses. */
  exchange(input: { code: string; redirectURI: string }): Promise<SlackIdentity | undefined>
}

export type SlackProviderFactory = (input: { clientID: string; clientSecret: string }) => SlackProvider

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function slackID(value: unknown): string | undefined {
  const id = stringField(value)
  return id && SLACK_ID_PATTERN.test(id) ? id : undefined
}

function slackEmail(value: unknown): string | undefined {
  const email = stringField(value)?.trim().toLowerCase()
  return email && EMAIL_PATTERN.test(email) ? email : undefined
}

/** Map an OpenID Connect profile to the identity the sign-in needs. */
export function slackIdentity(profile: Record<string, unknown>): SlackIdentity | undefined {
  const teamID = slackID(profile["https://slack.com/team_id"])
  const userID = slackID(profile["https://slack.com/user_id"]) ?? slackID(profile.sub)
  const email = slackEmail(profile.email)
  const name = stringField(profile.name) ?? email
  if (!teamID || !userID || !email || !name) return undefined
  return { teamID, userID, email, emailVerified: profile.email_verified === true, name }
}

/**
 * The real Slack provider from Better Auth's social-providers registry. Its
 * default scopes are `openid profile email`, exactly the sign-in scopes.
 */
export function betterAuthSlackProvider(input: { clientID: string; clientSecret: string }): SlackProvider {
  const provider = slack({ clientId: input.clientID, clientSecret: input.clientSecret })
  return {
    authorizeURL: async ({ state, redirectURI }) =>
      (await provider.createAuthorizationURL({ state, codeVerifier: "", redirectURI })).toString(),
    exchange: async ({ code, redirectURI }) => {
      try {
        const tokens = await provider.validateAuthorizationCode({ code, redirectURI })
        const info = await provider.getUserInfo(tokens)
        if (!info) return undefined
        const profile: Record<string, unknown> = info.data
        return slackIdentity(profile)
      } catch {
        return undefined
      }
    },
  }
}

// ── Session ────────────────────────────────────────────────────

/** HMAC signature exactly as Better Auth signs its session cookie. */
async function signedCookieValue(secret: string, value: string): Promise<string> {
  const signature = await hmacSign(secret, value)
  return encodeURIComponent(`${value}.${btoa(String.fromCharCode(...signature))}`)
}

/**
 * The AUTH-1 session cookie: Better Auth's own cookie name, attributes and
 * lifetime from the auth context, signed the way Better Auth reads it back.
 * Exported as the seam test/auth-slack.test.ts cross-checks against a real
 * Better Auth sign-in; the routes are its only production callers.
 */
export async function sessionCookie(context: SlackAuthContext, token: string): Promise<string> {
  const cookie = context.authCookies.sessionToken
  const sameSite = cookie.attributes.sameSite?.toLowerCase() as SerializeOptions["sameSite"]
  return serialize(cookie.name, await signedCookieValue(context.secret, token), {
    ...cookie.attributes,
    sameSite,
    encode: (value) => value,
  })
}

async function resolveSlackUser(context: SlackAuthContext, identity: SlackIdentity) {
  const existing = await context.internalAdapter.findUserByEmail(identity.email)
  // Never sign in an unverified local account from a provider claim: that is
  // the account pre-hijack shape. Better Auth refuses the same link.
  if (existing) return existing.user.emailVerified === true ? existing.user : undefined
  if (!identity.emailVerified) return undefined
  return context.internalAdapter.createUser(
    { email: identity.email, name: identity.name, emailVerified: true },
    { method: "oauth", oauth: { providerId: "slack", profile: { teamID: identity.teamID, userID: identity.userID } } },
  )
}

interface SlackBindingInput {
  session: { id: string; userId: string }
  identity: SlackIdentity
  tenantID: string
  audit: SlackAuditSink
}

async function bindSlackSession(env: SlackAuthEnv, input: SlackBindingInput): Promise<void> {
  const { session, identity, tenantID, audit } = input
  try {
    const agentID = env.TENANCY ? await defaultAgentID(env.TENANCY, tenantID) : null
    const binding = agentID
      ? await writeAuthBinding(env, {
          sessionID: session.id,
          tenantID,
          agentID,
          slackTeamID: identity.teamID,
          userID: session.userId,
        })
      : null
    if (!binding) audit({ event: "auth.slack.binding_failed", teamID: identity.teamID, tenantID })
  } catch {
    audit({ event: "auth.slack.binding_failed", teamID: identity.teamID, tenantID })
  }
}

async function createSlackSession(
  env: SlackAuthEnv,
  identity: SlackIdentity,
  tenantID: string,
  audit: SlackAuditSink,
): Promise<Response> {
  const hooks: AuthHooks = {
    onSessionCreated: (session) => bindSlackSession(env, { session, identity, tenantID, audit }),
  }
  const context = await createAuth(env, hooks).$context
  const user = await resolveSlackUser(context, identity)
  if (!user) {
    return refuse(audit, 403, "email_unverified", { teamID: identity.teamID, tenantID })
  }
  const session = await context.internalAdapter.createSession(user.id)
  const headers = new Headers({ location: "/", "set-cookie": await sessionCookie(context, session.token) })
  audit({ event: "auth.slack.signed_in", teamID: identity.teamID, tenantID })
  return new Response(null, { status: 303, headers })
}

// ── Routes ─────────────────────────────────────────────────────

export interface SlackAuthDeps {
  /** Clock seam for expiry tests. */
  now?: () => number
  /** Slack seam: fixtures never call the network. */
  provider?: SlackProviderFactory
  /** Vault seam: tests supply the secret instead of reading a DO. */
  readClientSecret?: (env: SlackAuthEnv) => Promise<string | undefined>
  /** Audit sink; defaults to structured logs. */
  audit?: SlackAuditSink
}

interface SlackSetup {
  config: SlackAuthConfig
  clientSecret: string
  authSecret: string
}

function refuse(
  audit: SlackAuditSink,
  status: number,
  reason: SlackAuditReason,
  extra: { teamID?: string; tenantID?: string } = {},
): Response {
  audit({ event: "auth.slack.refused", reason, status, ...extra })
  return Response.json({ error: "Slack sign-in was refused", reason }, { status })
}

function methodNotAllowed(allow: string): Response {
  return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow } })
}

function inert(): Response {
  return Response.json({ error: "Slack sign-in is not configured", configured: false }, { status: 501 })
}

/** Resolve config + client secret + state secret, or the inert/refusal response. */
async function slackSetup(
  env: SlackAuthEnv,
  deps: SlackAuthDeps,
  audit: SlackAuditSink,
): Promise<SlackSetup | Response> {
  const config = slackConfig(env)
  if (!config) return inert()
  const clientSecret = await (deps.readClientSecret ?? readSlackClientSecret)(env)
  if (!clientSecret) return inert()
  if (!env.BETTER_AUTH_SECRET) return refuse(audit, 503, "auth_unavailable")
  return { config, clientSecret, authSecret: env.BETTER_AUTH_SECRET }
}

function authUnavailable(error: unknown, audit: SlackAuditSink): Response {
  if (error instanceof AuthConfigError) return refuse(audit, 503, "auth_unavailable")
  throw error
}

async function slackContext(env: SlackAuthEnv, hooks?: AuthHooks): Promise<SlackAuthContext> {
  return createAuth(env, hooks).$context
}

function slackProvider(deps: SlackAuthDeps, setup: SlackSetup): SlackProvider {
  return (deps.provider ?? betterAuthSlackProvider)({
    clientID: setup.config.clientID,
    clientSecret: setup.clientSecret,
  })
}

/** Reserve the nonce; false means the store is unavailable, never "retry". */
async function reserveState(context: SlackAuthContext, nonce: string, expiresAt: number): Promise<boolean> {
  try {
    return await authStateStore(context).reserve({ nonce, expiresAt })
  } catch {
    return false
  }
}

/** What both OAuth routes need after the shared method, audit and config checks. */
type SlackRouteContext = {
  request: Request
  url: URL
  env: SlackAuthEnv
  deps: SlackAuthDeps
  setup: SlackSetup
  audit: SlackAuditSink
}

async function startRoute(route: SlackRouteContext): Promise<Response> {
  const { url, env, deps, setup, audit } = route
  const requested = url.searchParams.get("redirect_uri")
  const redirectURI = requested === null ? setup.config.redirectURI : allowedRedirect(setup.config, requested)
  if (!redirectURI) return refuse(audit, 400, "redirect_not_allowed")

  let context: SlackAuthContext
  try {
    context = await slackContext(env)
  } catch (error) {
    return authUnavailable(error, audit)
  }

  const nonce = slackStateNonce()
  const expiresAt = (deps.now?.() ?? Date.now()) + SLACK_STATE_TTL_MS
  if (!(await reserveState(context, nonce, expiresAt))) return refuse(audit, 503, "state_unavailable")
  const state = await signSlackState(setup.authSecret, { nonce, expiresAt, redirectURI })
  const location = await slackProvider(deps, setup).authorizeURL({ state, redirectURI })
  return new Response(null, {
    status: 302,
    headers: { location, "set-cookie": stateCookie(secureCookie(env), nonce) },
  })
}

/** Resolve the Slack team to exactly one tenant; throws when D1 is unavailable. */
async function tenantForTeam(env: SlackAuthEnv, teamID: string): Promise<string | undefined> {
  if (!env.TENANCY) throw new Error("TENANCY is required for Slack sign-in")
  const row = await env.TENANCY.prepare("SELECT id FROM tenants WHERE slack_team_id = ?1")
    .bind(teamID)
    .first<{ id: string }>()
  return row?.id
}

async function completeSignIn(
  env: SlackAuthEnv,
  identity: SlackIdentity,
  audit: SlackAuditSink,
): Promise<Response> {
  let tenantID: string | undefined
  try {
    tenantID = await tenantForTeam(env, identity.teamID)
  } catch {
    return refuse(audit, 503, "tenancy_unavailable", { teamID: identity.teamID })
  }
  if (!tenantID) return refuse(audit, 403, "team_unknown", { teamID: identity.teamID })
  try {
    return await createSlackSession(env, identity, tenantID, audit)
  } catch (error) {
    if (error instanceof AuthConfigError) return refuse(audit, 503, "auth_unavailable", { teamID: identity.teamID })
    return refuse(audit, 503, "session_failed", { teamID: identity.teamID, tenantID })
  }
}

interface CallbackInput {
  request: Request
  url: URL
  env: SlackAuthEnv
  deps: SlackAuthDeps
  audit: SlackAuditSink
}

type CallbackState = { ok: true; state: SlackState } | { ok: false; response: Response }

/** Every check that must pass before the state is consumed. */
async function checkedCallbackState(
  input: CallbackInput,
  setup: SlackSetup,
  now: number,
): Promise<CallbackState> {
  const { url, audit } = input
  const verified = await verifySlackState(setup.authSecret, url.searchParams.get("state"), now)
  if (!verified.ok) return { ok: false, response: refuse(audit, 400, verified.reason) }
  const state = verified.state
  if (allowedRedirect(setup.config, state.redirectURI) !== state.redirectURI) {
    return { ok: false, response: refuse(audit, 400, "redirect_not_allowed") }
  }
  const echoed = url.searchParams.get("redirect_uri")
  if (echoed !== null && echoed !== state.redirectURI) {
    return { ok: false, response: refuse(audit, 400, "redirect_mismatch") }
  }
  const bound = cookieValue(input.request, STATE_COOKIE)
  if (!bound || !constantTimeEqual(bound, state.nonce)) {
    return { ok: false, response: refuse(audit, 400, "state_mismatch") }
  }
  return { ok: true, state }
}

type Consumed = "ok" | "replayed" | "unavailable"

/** Consume before the exchange: a refusal still spends the state. */
async function consumeState(context: SlackAuthContext, nonce: string): Promise<Consumed> {
  try {
    return (await authStateStore(context).consume(nonce)) ? "ok" : "replayed"
  } catch {
    return "unavailable"
  }
}

function consumptionRefusal(audit: SlackAuditSink, consumed: Exclude<Consumed, "ok">): Response {
  return consumed === "replayed"
    ? refuse(audit, 400, "state_replayed")
    : refuse(audit, 503, "state_unavailable")
}

/** Exchange the spent state's code and sign the identity in. */
async function exchangeAndSignIn(
  input: CallbackInput,
  setup: SlackSetup,
  state: SlackState,
): Promise<Response> {
  const { url, env, deps, audit } = input
  if (url.searchParams.has("error")) return refuse(audit, 400, "provider_error")
  const code = url.searchParams.get("code")
  if (!code) return refuse(audit, 400, "code_missing")
  const identity = await slackProvider(deps, setup).exchange({ code, redirectURI: state.redirectURI })
  if (!identity) return refuse(audit, 502, "exchange_failed")
  return completeSignIn(env, identity, audit)
}

async function callbackRoute(route: SlackRouteContext): Promise<Response> {
  const { request, url, env, deps, setup, audit } = route
  const input: CallbackInput = { request, url, env, deps, audit }
  const checked = await checkedCallbackState(input, setup, deps.now?.() ?? Date.now())
  if (!checked.ok) return checked.response

  let context: SlackAuthContext
  try {
    context = await slackContext(env)
  } catch (error) {
    return authUnavailable(error, audit)
  }
  const consumed = await consumeState(context, checked.state.nonce)
  if (consumed !== "ok") return consumptionRefusal(audit, consumed)
  return exchangeAndSignIn(input, setup, checked.state)
}

/** Fixed dispatcher entry: route /api/auth/slack[/start|/callback]. */
export async function handleSlackAuthRoute(
  request: Request,
  env: Env,
  deps: SlackAuthDeps = {},
): Promise<Response> {
  const url = new URL(request.url)
  const slackEnv = env as SlackAuthEnv
  const start = url.pathname === SLACK_ROUTE || url.pathname === `${SLACK_ROUTE}/start`
  if (!start && url.pathname !== `${SLACK_ROUTE}/callback`) {
    return Response.json({ error: "not found" }, { status: 404 })
  }
  if (request.method !== "GET") return methodNotAllowed("GET")
  const audit = deps.audit ?? defaultAudit
  const setup = await slackSetup(slackEnv, deps, audit)
  if (setup instanceof Response) return setup
  const route: SlackRouteContext = { request, url, env: slackEnv, deps, setup, audit }
  return start ? startRoute(route) : callbackRoute(route)
}
