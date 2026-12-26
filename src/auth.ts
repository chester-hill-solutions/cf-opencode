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

import { authFactory, defaults } from "./blood/api-auth-factory"
import { betterAuth } from "better-auth"
import type { BetterAuthOptions } from "better-auth"
import { drizzle } from "drizzle-orm/d1"
import { AuthConfigError, withSecureAuthDefaults } from "@chester-hill-solutions/auth"
import { drizzleAdapter } from "@chester-hill-solutions/auth-d1/drizzle-adapter"
import { authSchema } from "@chester-hill-solutions/auth-d1/schema"
import { localDevelopmentOrigin, trustedAuthOrigins } from "./auth-origins"
import { signupEnabled } from "./auth-config"
import type { Env } from "./env"
import { emailSender, passwordResetEmail, verificationEmail, type EmailSender } from "./email"
import { logEvent } from "./log"

/**
 * Idle window: the session expires 30 minutes after its last use.
 * Better Auth refreshes the expiry on every request (updateAge 0), which is
 * exactly a sliding idle window.
 */
export const SESSION_IDLE_SECONDS = defaults.session.expiresIn
/** Absolute cap: no session is accepted 8 hours after it was created. */
export const SESSION_ABSOLUTE_SECONDS = defaults.absolute

/** Minimum password length; longer than Better Auth's default of 8. */
export const MIN_PASSWORD_LENGTH = defaults.password.minPasswordLength
/** Verification links expire after one hour. */
export const EMAIL_VERIFICATION_TOKEN_SECONDS = defaults.verification.expiresIn
/** Password-reset links expire after one hour. */
export const RESET_PASSWORD_TOKEN_SECONDS = defaults.password.resetPasswordTokenExpiresIn
/** Better Auth limiter: base budget per address and path. */
export const AUTH_LIMITER_MAX = defaults.limiter.max
/** Better Auth limiter: rolling window in seconds. */
export const AUTH_LIMITER_WINDOW_SECONDS = defaults.limiter.window
/**
 * Tighter budgets for the endpoints that mint credentials or send mail. The
 * defaults in Better Auth are 3 per 10 seconds for sign-in/up, which is too
 * tight for a real client retry; these are still small enough to matter.
 */
export const AUTH_LIMITER_RULES = defaults.limiter.customRules

/**
 * Exact session cookie name. Better Auth 1.7 always prefixes secure cookies
 * with `__Secure-`, so `__Host-` cannot be configured through
 * advanced.cookies; we set the base name and Better Auth produces this one.
 * Attributes are HttpOnly, Secure, SameSite=Lax, Path=/ (no Domain).
 */
export const SESSION_COOKIE_NAME = defaults.secureCookie
/** The base name handed to Better Auth (it adds the `__Secure-` prefix). */
export const SESSION_COOKIE_BASE_NAME = defaults.cookie

/**
 * True when the request carries a session cookie this deployment could read:
 * the documented name, or the unprefixed base name under plain-http local
 * development. Anonymous requests stop here instead of constructing auth.
 */
export function hasSessionCookie(request: Pick<Request, "headers">): boolean {
  const cookies = request.headers.get("cookie") ?? ""
  return cookies.split(";").some((part) => {
    const name = part.trim().split("=")[0]
    return authFactory.cookie(name)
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
  override?: EmailSender,
): Pick<BetterAuthOptions, "emailAndPassword" | "emailVerification"> {
  const sender = override ?? emailSender(env)
  return {
    emailAndPassword: {
      ...defaults.password,
      disableSignUp: authFactory.disableSignup(signupEnabled(env, override)),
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
      ...defaults.verification,
    },
  }
}

/** Better Auth's in-isolate limiter; AUTH_RATE_LIMIT is the durable bound. */
function limiterOptions(env: AuthEnv): NonNullable<BetterAuthOptions["rateLimit"]> {
  return {
    enabled: authFactory.limiter(env.AUTH_LIMITER_ENABLED),
    ...defaults.limiter,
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

function assertAuthBindings(env: AuthEnv): asserts env is AuthEnv & {
  TENANCY: NonNullable<AuthEnv["TENANCY"]>
  APP_ORIGIN: string
  BETTER_AUTH_SECRET: string
} {
  const error = authFactory.required(env)
  if (error) throw new AuthConfigError(error)
}

/**
 * Build the auth instance. Throws AuthConfigError when the secret or origins
 * are missing, so an unconfigured deployment fails closed at request time
 * instead of issuing unsigned sessions.
 */
export function createAuth(env: AuthEnv, hooks: AuthHooks = {}) {
  assertAuthBindings(env)
  const development = localDevelopmentOrigin(env.APP_ORIGIN)
  const trustedOrigins = trustedAuthOrigins(env)
  const hooksForDatabase = databaseHooks(hooks)

  // The structural TenancyDatabase is the subset the resolver needs; the
  // deployed binding is a real D1Database, which is what Drizzle requires.
  const db = drizzle(env.TENANCY as D1Database, { schema: authSchema })

  const options: BetterAuthOptions = {
    appName: defaults.appName,
    database: drizzleAdapter(db, { provider: defaults.provider, schema: authSchema }),
    ...emailOptions(env, hooks.emailSender),
    rateLimit: limiterOptions(env),
    session: {
      ...defaults.session,
      cookieCache: { ...defaults.session.cookieCache },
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
        ipAddress: { ipAddressHeaders: [defaults.ipHeader] as string[] },
        cookies: { session_token: { name: SESSION_COOKIE_BASE_NAME } },
      },
    },
    { ...(development ? defaults.development : defaults.production) },
  )
  return betterAuth({ ...options, ...secured })
}
