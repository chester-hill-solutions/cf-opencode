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
import { signIn } from "./blood/api-auth-slack"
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

const STATE_VERSION = "v1"
const STATE_PURPOSE = "slack-signin"
/** Browser-bound half of the state: the callback must present the nonce it started with. */
const STATE_COOKIE = "aboiteau_slack_state"
const STATE_COOKIE_PATH = "/api/auth/slack"
const NONCE_PATTERN = /^[A-Za-z0-9_-]+$/
const SLACK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// Fail closed if a mismatched planner ever requests an absent host value.
function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Missing Slack sign-in input")
  return value
}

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
    return signIn.redirect(new URL(trimmed)) ? trimmed : undefined
  } catch {
    return undefined
  }
}

/** Parse the Slack configuration, or undefined when it is absent or inconsistent. */
export function slackConfig(env: SlackAuthEnv): SlackAuthConfig | undefined {
  const clientID = env.SLACK_CLIENT_ID?.trim()
  const redirectURI = validRedirect(env.SLACK_REDIRECT_URI)
  if (!signIn.config(Boolean(clientID), Boolean(redirectURI))) return undefined
  const listed = (env.SLACK_REDIRECT_ALLOWLIST ?? "")
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
  const allowlist = [...new Set(listed.length > 0 ? listed : [required(redirectURI)])]
  // The exact URI must itself be listed, and every entry must be a safe URL.
  const included = allowlist.includes(required(redirectURI))
  return signIn.config(true, true, included, included && allowlist.every((entry) => validRedirect(entry) !== undefined))
    ? { clientID: required(clientID), redirectURI: required(redirectURI), redirectAllowlist: allowlist }
    : undefined
}

/** One allowlist decision for an explicitly requested redirect. */
export function allowedRedirect(config: SlackAuthConfig, requested: string): string | undefined {
  return selectRedirect(config, requested.trim())
}

function selectRedirect(config: SlackAuthConfig, candidate: string | undefined): string | undefined {
  const choice = signIn.selection(candidate !== undefined, candidate !== undefined && config.redirectAllowlist.includes(candidate))
  if (choice === 0) return config.redirectURI
  return choice === 1 ? candidate : undefined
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
  return typeof value === "string" && signIn.identifier(true, value.length, NONCE_PATTERN.test(value)) ? value : undefined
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
  const length = state ? state.length : 0
  const initial = signIn.state(length)
  if (initial !== "split") return { ok: false, reason: initial }
  const parts = splitState(required(state))
  const split = signIn.state(length, parts ? 1 : 0)
  if (split !== "verify") return { ok: false, reason: split }
  const { payload, signature: bytes } = required(parts)
  const verified = await hmacVerify(secret, `${STATE_VERSION}.${payload}`, bytes)
  const signature = signIn.state(length, 1, verified ? 1 : 0)
  if (signature !== "parse") return { ok: false, reason: signature }
  const parsed = parseStatePayload(payload)
  const result = signIn.payload(length, Boolean(parsed), now >= (parsed?.expiresAt ?? NaN))
  return result === "valid" ? { ok: true, state: required(parsed) } : { ok: false, reason: result }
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
  return id && signIn.identifier(false, id.length, SLACK_ID_PATTERN.test(id)) ? id : undefined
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
  if (!signIn.profile(Boolean(teamID), Boolean(userID), Boolean(email), Boolean(name))) return undefined
  return {
    teamID: required(teamID), userID: required(userID), email: required(email),
    emailVerified: profile.email_verified === true, name: required(name),
  }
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
  const action = signIn.user(Boolean(existing), existing ? existing.user.emailVerified === true : Boolean(identity.emailVerified))
  if (action === "session") return required(existing).user
  if (action === "email_unverified") return undefined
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
    const binding = signIn.binding(Boolean(agentID)) === "write"
      ? await writeAuthBinding(env, {
          sessionID: session.id,
          tenantID,
          agentID: required(agentID),
          slackTeamID: identity.teamID,
          userID: session.userId,
        })
      : null
    if (signIn.binding(Boolean(agentID), binding ? 1 : 0) === "bindingFailed") audit({ event: "auth.slack.binding_failed", teamID: identity.teamID, tenantID })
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
    return refuse(audit, "email_unverified", { teamID: identity.teamID, tenantID })
  }
  const session = await context.internalAdapter.createSession(user.id)
  const headers = new Headers({ location: "/", "set-cookie": await sessionCookie(context, session.token) })
  audit({ event: "auth.slack.signed_in", teamID: identity.teamID, tenantID })
  return new Response(null, { status: signIn.status("signedIn"), headers })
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
  reason: SlackAuditReason,
  extra: { teamID?: string; tenantID?: string } = {},
): Response {
  const status = signIn.status(reason)
  audit({ event: "auth.slack.refused", reason, status, ...extra })
  return Response.json({ error: "Slack sign-in was refused", reason }, { status })
}

function methodNotAllowed(allow: string): Response {
  return Response.json({ error: "method not allowed" }, { status: signIn.status("method"), headers: { allow } })
}

function inert(): Response {
  return Response.json({ error: "Slack sign-in is not configured", configured: false }, { status: signIn.status("inert") })
}

/** Resolve config + client secret + state secret, or the inert/refusal response. */
async function slackSetup(
  env: SlackAuthEnv,
  deps: SlackAuthDeps,
  audit: SlackAuditSink,
): Promise<SlackSetup | Response> {
  const config = slackConfig(env)
  if (signIn.setup(Boolean(config)) === "inert") return inert()
  const clientSecret = await (deps.readClientSecret ?? readSlackClientSecret)(env)
  const action = signIn.setup(true, clientSecret ? 1 : 0, Boolean(clientSecret && env.BETTER_AUTH_SECRET))
  if (action === "inert") return inert()
  if (action === "auth_unavailable") return refuse(audit, action)
  return { config: required(config), clientSecret: required(clientSecret), authSecret: required(env.BETTER_AUTH_SECRET) }
}

function authUnavailable(error: unknown, audit: SlackAuditSink): Response {
  if (error instanceof AuthConfigError) return refuse(audit, "auth_unavailable")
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
  const redirectURI = selectRedirect(setup.config, requested?.trim())
  if (signIn.start(Boolean(redirectURI)) !== "reserve") return refuse(audit, "redirect_not_allowed")

  let context: SlackAuthContext
  try {
    context = await slackContext(env)
  } catch (error) {
    return authUnavailable(error, audit)
  }

  const nonce = slackStateNonce()
  const expiresAt = (deps.now?.() ?? Date.now()) + SLACK_STATE_TTL_MS
  const reserved = await reserveState(context, nonce, expiresAt)
  if (signIn.start(true, reserved ? 1 : 0) !== "signAuthorize") return refuse(audit, "state_unavailable")
  const state = await signSlackState(setup.authSecret, { nonce, expiresAt, redirectURI: required(redirectURI) })
  const location = await slackProvider(deps, setup).authorizeURL({ state, redirectURI: required(redirectURI) })
  return new Response(null, {
    status: signIn.status("signAuthorize"),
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
  let outcome: -1 | 0 | 1
  try {
    tenantID = await tenantForTeam(env, identity.teamID)
    outcome = tenantID ? 1 : 0
  } catch {
    outcome = -1
  }
  const action = signIn.tenant(outcome)
  if (action !== "lookup") return refuse(audit, action, { teamID: identity.teamID })
  try {
    return await createSlackSession(env, identity, required(tenantID), audit)
  } catch (error) {
    if (error instanceof AuthConfigError) return refuse(audit, "auth_unavailable", { teamID: identity.teamID })
    return refuse(audit, "session_failed", { teamID: identity.teamID, tenantID })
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
  if (!verified.ok) return { ok: false, response: refuse(audit, verified.reason) }
  const state = verified.state
  const allowed = allowedRedirect(setup.config, state.redirectURI) === state.redirectURI
  const echoed = allowed ? url.searchParams.get("redirect_uri") : null
  const action = signIn.callback(allowed, echoed === null || echoed === state.redirectURI)
  if (action !== "cookie") return { ok: false, response: refuse(audit, action) }
  const bound = cookieValue(input.request, STATE_COOKIE)
  const next = signIn.callback(true, true, bound && constantTimeEqual(bound, state.nonce) ? 1 : 0)
  if (next !== "consume") return { ok: false, response: refuse(audit, next) }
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

/** Exchange the spent state's code and sign the identity in. */
async function exchangeAndSignIn(
  input: CallbackInput,
  setup: SlackSetup,
  state: SlackState,
  consumed: Consumed,
): Promise<Response> {
  const { url, env, deps, audit } = input
  const error = consumed === "ok" && url.searchParams.has("error")
  const code = consumed === "ok" && !error ? url.searchParams.get("code") : null
  const action = signIn.spent(consumed, error, Boolean(code))
  if (action !== "exchange") return refuse(audit, action)
  const identity = await slackProvider(deps, setup).exchange({ code: required(code), redirectURI: state.redirectURI })
  const next = signIn.spent(consumed, error, true, identity ? 1 : 0)
  if (next !== "tenant") return refuse(audit, next)
  return completeSignIn(env, required(identity), audit)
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
  return exchangeAndSignIn(input, setup, checked.state, consumed)
}

/** Fixed dispatcher entry: route /api/auth/slack[/start|/callback]. */
export async function handleSlackAuthRoute(
  request: Request,
  env: Env,
  deps: SlackAuthDeps = {},
): Promise<Response> {
  const url = new URL(request.url)
  const slackEnv = env as SlackAuthEnv
  const action = signIn.route(url.pathname, request.method)
  if (action === "missing") {
    return Response.json({ error: "not found" }, { status: signIn.status("missing") })
  }
  if (action === "method") return methodNotAllowed("GET")
  const audit = deps.audit ?? defaultAudit
  const setup = await slackSetup(slackEnv, deps, audit)
  if (setup instanceof Response) return setup
  const route: SlackRouteContext = { request, url, env: slackEnv, deps, setup, audit }
  return action === "start" ? startRoute(route) : callbackRoute(route)
}
