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
import { emailFrom, emailSender, type EmailSender } from "./email"

/**
 * Idle window: the session expires 30 minutes after its last use.
 * Better Auth refreshes the expiry on every request (updateAge 0), which is
 * exactly a sliding idle window.
 */
export const SESSION_IDLE_SECONDS = 30 * 60
/** Absolute cap: no session is accepted 8 hours after it was created. */
export const SESSION_ABSOLUTE_SECONDS = 8 * 60 * 60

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
>

/** The shape the session hook needs; no token or email is copied. */
export interface CreatedSession {
  id: string
  userId: string
}

export interface AuthHooks {
  /** Runs after Better Auth stores a session; used to write the tenant binding. */
  onSessionCreated?: (session: CreatedSession) => Promise<void>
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
  const from = emailFrom(env)

  // The structural TenancyDatabase is the subset the resolver needs; the
  // deployed binding is a real D1Database, which is what Drizzle requires.
  const db = drizzle(env.TENANCY as D1Database, { schema: authSchema })

  const options: BetterAuthOptions = {
    appName: "Aboiteau",
    database: drizzleAdapter(db, { provider: "sqlite", schema: authSchema }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      requireEmailVerification: false,
    },
    emailVerification: {
      sendVerificationEmail: async ({ user, url }) => {
        await sender.send({
          to: user.email,
          subject: "Verify your email",
          text: `Verify your email for ${from.name}: ${url}`,
        })
      },
    },
    session: {
      expiresIn: SESSION_IDLE_SECONDS,
      updateAge: 0,
      freshAge: SESSION_IDLE_SECONDS,
      // Stateless cookie cache would hide a revocation until it expires.
      cookieCache: { enabled: false },
    },
    ...(hooks.onSessionCreated
      ? {
          databaseHooks: {
            session: {
              create: {
                after: async (session) => {
                  await hooks.onSessionCreated?.({ id: session.id, userId: session.userId })
                },
              },
            },
          },
        }
      : {}),
  }

  // The preset owns the secret, origins and cookie hardening. It returns the
  // literal it was given, so the hardened attributes it adds at runtime are
  // spread back into the Better Auth options.
  const secured = withSecureAuthDefaults(
    {
      secret: env.BETTER_AUTH_SECRET,
      baseURL: env.APP_ORIGIN,
      trustedOrigins,
      advanced: { cookies: { session_token: { name: SESSION_COOKIE_BASE_NAME } } },
    },
    {
      mode: development ? "development" : "production",
      allowInsecureLocalhostDevFallback: development,
    },
  )
  return betterAuth({ ...options, ...secured })
}
