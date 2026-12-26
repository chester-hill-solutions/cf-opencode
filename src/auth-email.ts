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
import { Claim, emailLayout, emailPolicy, Probe, Redirect } from "./blood/api-auth-email"

function isJson(message: Request | Response): boolean {
  return (message.headers.get("content-type") ?? "").includes("application/json")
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
  for (const field of emailLayout().redirects) {
    const value = record[field]
    if (typeof value !== "string") continue
    const target = safePostLoginRedirectPath(request, value, { blockedPaths: emailLayout().blocked })
    const action = emailPolicy.redirect(target === null, target === value)
    if (action === Redirect.Delete) {
      delete record[field]
      changed = true
    } else if (action === Redirect.Replace) {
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
  if (!emailPolicy.sanitize(request.method, isJson(request))) return request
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

function reply({ body, ...init }: ReturnType<typeof emailLayout>["spent"]): Response {
  return Response.json(body, init)
}

/** Convert only known auth configuration failures into a controlled response. */
function configuredAuth(env: Env, hooks: AuthHooks): ReturnType<typeof createAuth> | Response {
  try {
    return createAuth(env, authHooks(env, hooks))
  } catch (error) {
    const status = emailPolicy.configuration(error instanceof AuthConfigError)
    if (status) return reply({ ...emailLayout().configuration, status })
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
  const { body, status } = emailLayout().pending
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  return Response.json(body, { status, headers })
}

// ── Single-use verification links ─────────────────────────────────

async function tokenFingerprint(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** Claim a token for one request; null means another request already spent it. */
async function claimVerificationToken(db: TenancyDatabase, token: string): Promise<string | null> {
  const id = `${emailLayout().claimPrefix}${await tokenFingerprint(token)}`
  const result = await db
    .prepare(
      `INSERT INTO verification (id, identifier, value, expires_at)
       VALUES (?1, ?1, 'claimed', ?2)
       ON CONFLICT(id) DO NOTHING`,
    )
    .bind(id, Date.now() + emailLayout().ttl)
    .run()
  return changedRows(result) > 0 ? id : null
}

async function releaseVerificationClaim(db: TenancyDatabase, id: string): Promise<void> {
  await db.prepare("DELETE FROM verification WHERE id = ?1").bind(id).run()
}

async function verificationSignal(response: Response, probe: Probe): Promise<boolean | undefined> {
  try {
    if (probe === Probe.Location) {
      return new URL(response.headers.get("location") ?? "", "https://placeholder.invalid").searchParams.has("error")
    }
    if (probe === Probe.Json) {
      const body = (await response.clone().json()) as { status?: unknown }
      return body.status === true
    }
  } catch {
    // Malformed responses provide no evidence for releasing the claim.
  }
  return undefined
}

async function verifyEmailOnce(request: Request, env: Env, hooks: AuthHooks): Promise<Response> {
  const token = new URL(request.url).searchParams.get("token")
  const db = env.TENANCY
  const auth = configuredAuth(env, hooks)
  if (auth instanceof Response) return auth
  if (!emailPolicy.claim(!!db, !!token)) return auth.handler(request)
  if (!db || !token) throw new Error("Missing verification claim inputs")
  let claimID: string | null
  try {
    claimID = await claimVerificationToken(db, token)
  } catch {
    return claimFailure(emailPolicy.insert(true, false))
  }
  const result = emailPolicy.insert(false, !!claimID)
  if (result !== Claim.Forward) return claimFailure(result)
  if (!claimID) throw new Error("Missing verification claim")
  return forwardClaimed(request, auth, db, claimID)
}

async function forwardClaimed(
  request: Request,
  auth: ReturnType<typeof createAuth>,
  db: TenancyDatabase,
  claimID: string,
): Promise<Response> {
  let response: Response
  try {
    response = await auth.handler(request)
  } catch (error) {
    if (emailPolicy.release(emailPolicy.probe(true, 0, false, false))) {
      await releaseVerificationClaim(db, claimID).catch(() => undefined)
    }
    throw error
  }
  const probe = emailPolicy.probe(false, response.status, !!response.headers.get("location"), isJson(response))
  if (emailPolicy.release(probe, await verificationSignal(response, probe))) {
    await releaseVerificationClaim(db, claimID).catch(() => undefined)
  }
  return response
}

function claimFailure(result: Claim): Response {
  if (result === Claim.Spent) return reply(emailLayout().spent)
  if (result === Claim.Unavailable) return reply(emailLayout().unavailable)
  throw new Error("Invalid verification failure")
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
      if (!emailPolicy.userCreated(!!env.TENANCY) || !env.TENANCY) return
      try {
        await ensureTenantForUser(env.TENANCY, user)
      } catch {
        logProvisioningFailure()
      }
    },
    onSessionCreated: async (session) => {
      const run = async (step: "provision" | "bind") => {
        try {
          if (step === "provision") await provisionSessionTenant(env, session)
          else await ensureSessionBinding(env, session)
        } catch {
          if (step === "provision") logProvisioningFailure()
          else logEvent(emailLayout().bindingFailure)
        }
      }
      const [first, second] = emailLayout().session
      await run(first)
      await run(second)
    },
  }
}

export async function handleEmailAuthRoute(
  request: Request,
  env: Env,
  hooks: AuthHooks = {},
): Promise<Response> {
  const path = new URL(request.url).pathname
  const { route, steps } = emailPolicy.route(request.method, path)
  let auth: ReturnType<typeof createAuth> | undefined
  let forwarded = request

  // A limiter or configuration response ends the plan before any body read.
  async function execute(index: number): Promise<Response> {
    switch (steps[index]) {
      case "limit": {
        const limited = await enforceRateLimit(env.AUTH_RATE_LIMIT, request, `${emailLayout().ratePrefix}${path}`)
        return limited ?? execute(index + 1)
      }
      case "verify":
        return verifyEmailOnce(request, env, hooks)
      case "configure": {
        const configured = configuredAuth(env, hooks)
        if (configured instanceof Response) return configured
        auth = configured
        return execute(index + 1)
      }
      case "sanitize":
        forwarded = await sanitizeRedirects(request)
        return execute(index + 1)
      case "forward": {
        if (!auth) throw new Error("Missing configured auth")
        const response = await auth.handler(forwarded)
        return emailPolicy.pending(route, response.status) ? pendingSignup(response) : response
      }
      default:
        throw new Error("Invalid email auth plan")
    }
  }
  return execute(0)
}
