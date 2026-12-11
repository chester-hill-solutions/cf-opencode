/**
 * Email + password provider routes.
 *
 * This is the seam AUTH-2 extends (verification, reset, invitations). It
 * already serves Better Auth's own /api/auth/* endpoints, so sign-up and
 * sign-in work, and it owns the policies that must hold for every flow:
 *
 * - post-login redirects are sanitized before Better Auth sees them;
 * - every new session provisions/repairs its tenant and gets its binding;
 * - a sign-up answer is the same pending body for a known and an unknown
 *   address, and a reset request never reveals whether an address exists;
 * - a verification link is single-use (Better Auth's verification token is a
 *   signed JWT, so the one-time claim is recorded here, as a hash);
 * - the credential-minting endpoints are rate limited by the durable
 *   AUTH_RATE_LIMIT binding, in front of Better Auth's own limiter.
 */

import { safePostLoginRedirectPath } from "@chester-hill-solutions/auth/redirect"
import { AuthConfigError } from "@chester-hill-solutions/auth"
import { createAuth, type AuthHooks } from "./auth"
import { ensureSessionBinding } from "./auth-session"
import type { Env } from "./env"
import { logEvent } from "./log"
import { enforceRateLimit } from "./rate-limit"
import { ensureTenantForUser, logProvisioningFailure, provisionSessionTenant } from "./tenant-provisioning"
import { changedRows, type TenancyDatabase } from "./tenancy"

/** Fields Better Auth may redirect to after a flow. */
const REDIRECT_FIELDS = ["callbackURL", "redirectTo", "errorCallbackURL", "newUserCallbackURL"] as const

const SIGN_UP_PATH = "/api/auth/sign-up/email"
const VERIFY_EMAIL_PATH = "/api/auth/verify-email"

/** Endpoints that mint a credential or send mail; these get the durable limit. */
const LIMITED_AUTH_PATHS: ReadonlySet<string> = new Set([
  SIGN_UP_PATH,
  "/api/auth/sign-in/email",
  "/api/auth/request-password-reset",
  "/api/auth/reset-password",
  "/api/auth/send-verification-email",
])

/**
 * Same-origin path for a redirect field, or null when the value is unsafe
 * (absolute URL, protocol-relative, backslash, or one of the blocked
 * sign-in pages). Null removes the field so Better Auth uses its default.
 */
function safeRedirect(request: Request, value: unknown): string | null {
  return typeof value === "string"
    ? safePostLoginRedirectPath(request, value, { blockedPaths: ["/api/auth", "/login"] })
    : null
}

function skipsSanitizing(request: Request): boolean {
  if (request.method === "GET" || request.method === "HEAD") return true
  return !(request.headers.get("content-type") ?? "").includes("application/json")
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function sanitizeRedirectFields(
  request: Request,
  body: Record<string, unknown>,
): { record: Record<string, unknown>; changed: boolean } {
  const record: Record<string, unknown> = { ...body }
  let changed = false
  for (const field of REDIRECT_FIELDS) {
    const value = record[field]
    if (typeof value !== "string") continue
    const target = safeRedirect(request, value)
    if (target === null) {
      delete record[field]
      changed = true
    } else if (target !== value) {
      record[field] = target
      changed = true
    }
  }
  return { record, changed }
}

/**
 * Rewrite JSON auth bodies so a client-supplied redirect can never leave the
 * origin. Non-JSON bodies (OAuth form posts) are left to Better Auth's own
 * trusted-origin validation.
 */
async function sanitizeRedirects(request: Request): Promise<Request> {
  if (skipsSanitizing(request)) return request
  const text = await request.text()
  const body = parseJsonObject(text)
  if (!body) return rebuild(request, text)
  const { record, changed } = sanitizeRedirectFields(request, body)
  return rebuild(request, changed ? JSON.stringify(record) : text)
}

function rebuild(request: Request, body: string): Request {
  const headers = new Headers(request.headers)
  headers.delete("content-length")
  return new Request(request.url, { method: request.method, headers, body })
}

function unavailableAuth(): Response {
  return Response.json(
    { error: "authentication is temporarily unavailable" },
    { status: 503, headers: { "cache-control": "no-store" } },
  )
}

/** Convert only known auth configuration failures into a controlled response. */
function configuredAuth(env: Env, hooks: AuthHooks): ReturnType<typeof createAuth> | Response {
  try {
    return createAuth(env, authHooks(env, hooks))
  } catch (error) {
    if (error instanceof AuthConfigError) return unavailableAuth()
    throw error
  }
}

// ── Sign-up answer ────────────────────────────────────────────────

/**
 * Replace a successful sign-up body with the one pending state, whether the
 * address was new or already registered. Better Auth already returns a
 * synthetic user for a duplicate; dropping the user object entirely makes the
 * two answers byte-identical instead of merely the same shape.
 */
function pendingSignup(response: Response): Response {
  if (response.status !== 200) return response
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  return Response.json({ pendingVerification: true }, { status: 200, headers })
}

// ── Single-use verification links ─────────────────────────────────

/**
 * Marker prefix in the auth `verification` table. The token itself is never
 * stored or logged: only its SHA-256 fingerprint names the row.
 */
const VERIFY_CLAIM_PREFIX = "auth-verify-claim:"
const VERIFY_CLAIM_TTL_MS = 24 * 60 * 60 * 1000

async function tokenFingerprint(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** Claim a token for one request; null means another request already spent it. */
async function claimVerificationToken(db: TenancyDatabase, token: string): Promise<string | null> {
  const id = `${VERIFY_CLAIM_PREFIX}${await tokenFingerprint(token)}`
  const result = await db
    .prepare(
      `INSERT INTO verification (id, identifier, value, expires_at)
       VALUES (?1, ?1, 'claimed', ?2)
       ON CONFLICT(id) DO NOTHING`,
    )
    .bind(id, Date.now() + VERIFY_CLAIM_TTL_MS)
    .run()
  return changedRows(result) > 0 ? id : null
}

async function releaseVerificationClaim(db: TenancyDatabase, id: string): Promise<void> {
  await db.prepare("DELETE FROM verification WHERE id = ?1").bind(id).run()
}

/**
 * Whether the forwarded verification failed. Success is a JSON status:true or
 * a redirect without an error parameter; anything else releases the claim so
 * an expired or malformed token is not burned for a later valid attempt.
 */
async function verificationFailed(response: Response): Promise<boolean> {
  if (response.status >= 400) return true
  const location = response.headers.get("location")
  if (location) {
    try {
      return new URL(location, "https://placeholder.invalid").searchParams.has("error")
    } catch {
      return false
    }
  }
  if ((response.headers.get("content-type") ?? "").includes("application/json")) {
    try {
      const body = (await response.clone().json()) as { status?: unknown }
      return body.status !== true
    } catch {
      return false
    }
  }
  return false
}

async function verifyEmailOnce(request: Request, env: Env, hooks: AuthHooks): Promise<Response> {
  const token = new URL(request.url).searchParams.get("token")
  const db = env.TENANCY
  const auth = configuredAuth(env, hooks)
  if (auth instanceof Response) return auth
  if (!db || !token) return auth.handler(request)
  let claimID: string | null
  try {
    claimID = await claimVerificationToken(db, token)
  } catch {
    return Response.json({ error: "verification is unavailable" }, { status: 503 })
  }
  if (!claimID) {
    return Response.json({ error: "verification link has already been used" }, { status: 400 })
  }
  let response: Response
  try {
    response = await auth.handler(request)
  } catch (error) {
    // A thrown verification must not burn the link.
    await releaseVerificationClaim(db, claimID).catch(() => undefined)
    throw error
  }
  if (await verificationFailed(response)) {
    await releaseVerificationClaim(db, claimID).catch(() => undefined)
  }
  return response
}

// ── Hooks ────────────────────────────────────────────────────────

/**
 * Provisioning and binding around Better Auth's own hooks. Both are best
 * effort: a D1 hiccup must not fail the sign-up or sign-in it is attached to,
 * and the next session creation repairs the tenant.
 */
function authHooks(env: Env, hooks: AuthHooks): AuthHooks {
  return {
    ...(hooks.emailSender ? { emailSender: hooks.emailSender } : {}),
    onUserCreated: async (user) => {
      if (!env.TENANCY) return
      try {
        await ensureTenantForUser(env.TENANCY, user)
      } catch {
        logProvisioningFailure()
      }
    },
    onSessionCreated: async (session) => {
      try {
        await provisionSessionTenant(env, session)
      } catch {
        logProvisioningFailure()
      }
      // A failed binding leaves the session usable for non-tenant routes but
      // tenant routes stay closed; it must not fail the sign-in itself.
      try {
        await ensureSessionBinding(env, session)
      } catch {
        logEvent("auth.binding.failed")
      }
    },
  }
}

export async function handleEmailAuthRoute(
  request: Request,
  env: Env,
  hooks: AuthHooks = {},
): Promise<Response> {
  const url = new URL(request.url)
  if (request.method === "POST" && LIMITED_AUTH_PATHS.has(url.pathname)) {
    const limited = await enforceRateLimit(env.AUTH_RATE_LIMIT, request, `auth:${url.pathname}`)
    if (limited) return limited
  }
  if (url.pathname === VERIFY_EMAIL_PATH) return verifyEmailOnce(request, env, hooks)
  const auth = configuredAuth(env, hooks)
  if (auth instanceof Response) return auth
  const response = await auth.handler(await sanitizeRedirects(request))
  return url.pathname === SIGN_UP_PATH ? pendingSignup(response) : response
}
