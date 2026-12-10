/**
 * Better Auth on D1 with the CHS secure defaults.
 *
 * One instance per call: configuration is cheap, and a cached instance would
 * outlive the request that built it (and its injected test sender). The
 * hardening preset is @chester-hill-solutions/auth's withSecureAuthDefaults:
 * it refuses a short or missing secret, refuses unconfigured or plaintext
 * trusted origins, and forces Secure/HttpOnly/SameSite=Lax cookies.
 *
 * Session lifetime: Better Auth has one sliding expiry, so the idle window is
 * the database expiry (30 minutes, refreshed on every use) and the 8-hour
 * absolute cap is enforced by auth-session.ts before authorization. A cookie
 * that survives 8 hours is rejected even though Better Auth refreshed it.
 */

import { betterAuth } from "better-auth"
import type { BetterAuthOptions } from "better-auth"
import { drizzle } from "drizzle-orm/d1"
import { AuthConfigError, withSecureAuthDefaults } from "@chester-hill-solutions/auth"
import { authTrustedOrigins } from "@chester-hill-solutions/auth/origin"
import { drizzleAdapter } from "@chester-hill-solutions/auth-d1/drizzle-adapter"
import { authSchema } from "@chester-hill-solutions/auth-d1/schema"
import type { Env } from "./env"
import { emailSender, passwordResetEmail, verificationEmail, type EmailSender } from "./email"
import { logEvent } from "./log"

/**
 * Idle window: the session expires 30 minutes after its last use.
 * Better Auth refreshes the expiry on every request (updateAge 0), which is
 * exactly a sliding idle window.
 */
export const SESSION_IDLE_SECONDS = 30 * 60
/** Absolute cap: no session is accepted 8 hours after it was created. */
export const SESSION_ABSOLUTE_SECONDS = 8 * 60 * 60

/** Minimum password length; longer than Better Auth's default of 8. */
export const MIN_PASSWORD_LENGTH = 12
/** Verification links expire after one hour. */
export const EMAIL_VERIFICATION_TOKEN_SECONDS = 60 * 60
/** Password-reset links expire after one hour. */
export const RESET_PASSWORD_TOKEN_SECONDS = 60 * 60
/** Better Auth limiter: base budget per address and path. */
export const AUTH_LIMITER_MAX = 100
/** Better Auth limiter: rolling window in seconds. */
export const AUTH_LIMITER_WINDOW_SECONDS = 60
/**
 * Tighter budgets for the endpoints that mint credentials or send mail. The
 * defaults in Better Auth are 3 per 10 seconds for sign-in/up, which is too
 * tight for a real client retry; these are still small enough to matter.
 */
export const AUTH_LIMITER_RULES = {
  "/sign-up/email": { window: 60, max: 10 },
  "/sign-in/email": { window: 60, max: 10 },
  "/request-password-reset": { window: 60, max: 5 },
  "/reset-password": { window: 60, max: 5 },
  "/send-verification-email": { window: 60, max: 5 },
} as const

/**
 * Exact session cookie name. Better Auth 1.7 always prefixes secure cookies
 * with `__Secure-`, so `__Host-` cannot be configured through
 * advanced.cookies; we set the base name and Better Auth produces this one.
 * Attributes are HttpOnly, Secure, SameSite=Lax, Path=/ (no Domain).
 */
export const SESSION_COOKIE_NAME = "__Secure-aboiteau_session"
/** The base name handed to Better Auth (it adds the `__Secure-` prefix). */
export const SESSION_COOKIE_BASE_NAME = "aboiteau_session"

/**
 * True when the request carries a session cookie this deployment could read:
 * the documented name, or the unprefixed base name under plain-http local
 * development. Anonymous requests stop here instead of constructing auth.
 */
export function hasSessionCookie(request: Pick<Request, "headers">): boolean {
  const cookies = request.headers.get("cookie") ?? ""
  return cookies.split(";").some((part) => {
    const name = part.trim().split("=")[0]
    return name === SESSION_COOKIE_NAME || name === SESSION_COOKIE_BASE_NAME
  })
}

/** The environment slice auth reads; tests can supply a literal secret. */
export type AuthEnv = Pick<
  Env,
  | "TENANCY"
  | "SETTINGS"
  | "BETTER_AUTH_SECRET"
  | "APP_ORIGIN"
  | "APP_TRUSTED_ORIGINS"
  | "EMAIL"
  | "EMAIL_FROM"
  | "EMAIL_FROM_NAME"
  | "SIGNUP_ENABLED"
  | "AUTH_LIMITER_ENABLED"
>

/** The shape the session hook needs; no token or email is copied. */
export interface CreatedSession {
  id: string
  userId: string
}

export interface AuthHooks {
  /** Runs after Better Auth stores a session; used to write the tenant binding. */
  onSessionCreated?: (session: CreatedSession) => Promise<void>
  /** Runs after Better Auth stores a user; used to provision the tenant. */
  onUserCreated?: (user: { id: string; email: string; name?: string | null }) => Promise<void>
  /** Test seam: capture messages instead of sending them. */
  emailSender?: EmailSender
}

/** True for the plaintext localhost origins a developer machine uses. */
function localDevelopmentOrigin(origin: string | undefined): boolean {
  if (!origin) return false
  try {
    const url = new URL(origin)
    if (url.protocol !== "http:") return false
    return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "::1"
  } catch {
    return false
  }
}

/**
 * Trusted origins for auth and CSRF: APP_ORIGIN first, then
 * APP_TRUSTED_ORIGINS. The CHS strict resolver refuses an empty list and
 * plaintext non-localhost origins; localhost http is allowed only behind the
 * explicit development flag.
 */
export function trustedAuthOrigins(
  env: Pick<AuthEnv, "APP_ORIGIN" | "APP_TRUSTED_ORIGINS">,
): string[] {
  const explicit = [env.APP_ORIGIN, ...(env.APP_TRUSTED_ORIGINS ?? "").split(/[,;\s]+/)]
    .map((origin) => origin?.trim())
    .filter((origin): origin is string => Boolean(origin))
  return authTrustedOrigins({
    explicit,
    allowInsecureLocalhostDevFallback: localDevelopmentOrigin(env.APP_ORIGIN),
  })
}

/** True when `origin` is one of the configured trusted origins. */
export function isTrustedAuthOrigin(
  env: Pick<AuthEnv, "APP_ORIGIN" | "APP_TRUSTED_ORIGINS">,
  origin: string | null,
): boolean {
  if (!origin) return false
  let normalized: string
  try {
    normalized = new URL(origin).origin
  } catch {
    return false
  }
  try {
    return trustedAuthOrigins(env).some((trusted) => trusted.toLowerCase() === normalized.toLowerCase())
  } catch {
    return false
  }
}

/** Delivery and token policy for the verification and reset flows. */
function emailOptions(
  env: AuthEnv,
  sender: EmailSender,
): Pick<BetterAuthOptions, "emailAndPassword" | "emailVerification"> {
  return {
    emailAndPassword: {
      enabled: true,
      minPasswordLength: MIN_PASSWORD_LENGTH,
      // Sign-up answers pending verification and creates no session; a
      // duplicate address gets the same synthetic body, so the response is
      // not an existence oracle. Sign-in of an unverified user is the
      // EMAIL_NOT_VERIFIED error Better Auth raises.
      requireEmailVerification: true,
      autoSignIn: false,
      // A reset is the recovery path: it must not leave old sessions alive.
      revokeSessionsOnPasswordReset: true,
      resetPasswordTokenExpiresIn: RESET_PASSWORD_TOKEN_SECONDS,
      ...(env.SIGNUP_ENABLED === "false" ? { disableSignUp: true } : {}),
      sendResetPassword: async ({ user, token }) => {
        try {
          await sender.send(passwordResetEmail(env, { to: user.email, token, name: user.name ?? undefined }))
        } catch {
          // The HTTP answer must stay identical for known and unknown
          // addresses, so a send failure is logged, never thrown.
          logEvent("auth.email.failed", { kind: "password-reset" })
        }
      },
      onPasswordReset: async () => {
        logEvent("auth.password.reset")
      },
    },
    emailVerification: {
      sendVerificationEmail: async ({ user, token }) => {
        try {
          await sender.send(verificationEmail(env, { to: user.email, token, name: user.name ?? undefined }))
        } catch {
          logEvent("auth.email.failed", { kind: "verification" })
        }
      },
      sendOnSignUp: true,
      // The verification link is the sign-in: it establishes the session.
      autoSignInAfterVerification: true,
      expiresIn: EMAIL_VERIFICATION_TOKEN_SECONDS,
    },
  }
}

/** Better Auth's in-isolate limiter; AUTH_RATE_LIMIT is the durable bound. */
function limiterOptions(env: AuthEnv): NonNullable<BetterAuthOptions["rateLimit"]> {
  return {
    enabled: env.AUTH_LIMITER_ENABLED !== "false",
    window: AUTH_LIMITER_WINDOW_SECONDS,
    max: AUTH_LIMITER_MAX,
    storage: "memory",
    customRules: AUTH_LIMITER_RULES,
  }
}

/** Model hooks only when a caller supplied them; absent keeps the defaults. */
function databaseHooks(hooks: AuthHooks): BetterAuthOptions["databaseHooks"] {
  if (!hooks.onSessionCreated && !hooks.onUserCreated) return undefined
  return {
    ...(hooks.onSessionCreated
      ? {
          session: {
            create: {
              after: async (session) => {
                await hooks.onSessionCreated?.({ id: session.id, userId: session.userId })
              },
            },
          },
        }
      : {}),
    ...(hooks.onUserCreated
      ? {
          user: {
            create: {
              after: async (user) => {
                await hooks.onUserCreated?.({ id: user.id, email: user.email, name: user.name })
              },
            },
          },
        }
      : {}),
  }
}

/**
 * Build the auth instance. Throws AuthConfigError when the secret or origins
 * are missing, so an unconfigured deployment fails closed at request time
 * instead of issuing unsigned sessions.
 */
export function createAuth(env: AuthEnv, hooks: AuthHooks = {}) {
  if (!env.TENANCY) throw new AuthConfigError("TENANCY D1 binding is required for auth")
  if (!env.APP_ORIGIN) throw new AuthConfigError("APP_ORIGIN is required for auth (https origin)")
  if (!env.BETTER_AUTH_SECRET) {
    throw new AuthConfigError("BETTER_AUTH_SECRET is required for auth (at least 32 characters)")
  }
  const development = localDevelopmentOrigin(env.APP_ORIGIN)
  const trustedOrigins = trustedAuthOrigins(env)
  const sender = hooks.emailSender ?? emailSender(env)
  const hooksForDatabase = databaseHooks(hooks)

  // The structural TenancyDatabase is the subset the resolver needs; the
  // deployed binding is a real D1Database, which is what Drizzle requires.
  const db = drizzle(env.TENANCY as D1Database, { schema: authSchema })

  const options: BetterAuthOptions = {
    appName: "Aboiteau",
    database: drizzleAdapter(db, { provider: "sqlite", schema: authSchema }),
    ...emailOptions(env, sender),
    rateLimit: limiterOptions(env),
    session: {
      expiresIn: SESSION_IDLE_SECONDS,
      updateAge: 0,
      freshAge: SESSION_IDLE_SECONDS,
      // Stateless cookie cache would hide a revocation until it expires.
      cookieCache: { enabled: false },
    },
    ...(hooksForDatabase ? { databaseHooks: hooksForDatabase } : {}),
  }

  // The preset owns the secret, origins and cookie hardening. It returns the
  // literal it was given, so the hardened attributes it adds at runtime are
  // spread back into the Better Auth options.
  const secured = withSecureAuthDefaults(
    {
      secret: env.BETTER_AUTH_SECRET,
      baseURL: env.APP_ORIGIN,
      trustedOrigins,
      advanced: {
        // Cloudflare's authoritative client address for the limiter, not a
        // spoofable forwarded header.
        ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] as string[] },
        cookies: { session_token: { name: SESSION_COOKIE_BASE_NAME } },
      },
    },
    {
      mode: development ? "development" : "production",
      allowInsecureLocalhostDevFallback: development,
    },
  )
  return betterAuth({ ...options, ...secured })
}
