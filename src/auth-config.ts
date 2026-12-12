/**
 * Public auth configuration.
 *
 * The browser needs two non-secret facts before it renders a sign-in form:
 * whether Slack sign-in is configured, and whether account creation is open.
 * This route answers only those booleans. It never mints OAuth state or echoes
 * a client id, redirect URI, secret or any other configuration value.
 */
import { trustedAuthOrigins } from "./auth-origins"
export const AUTH_CONFIG_PATH = "/api/auth/config"

/**
 * The configuration this route is allowed to read. Declared here rather than
 * pulled from Env so the public route has no dependency on the server graph.
 */
export type AuthConfigEnv = {
  SLACK_CLIENT_ID?: string
  SLACK_REDIRECT_URI?: string
  SIGNUP_ENABLED?: string
  EMAIL?: unknown
  EMAIL_FROM?: string
  TENANCY?: unknown
  BETTER_AUTH_SECRET?: string
  APP_ORIGIN?: string
  APP_TRUSTED_ORIGINS?: string
}

export interface AuthConfig {
  /** Slack sign-in has both a client id and a redirect URI. */
  slack: boolean
  /** Registration requires a configured verification sender. */
  signup: boolean
}

export function signupEnabled(env: Pick<AuthConfigEnv, "EMAIL" | "EMAIL_FROM" | "SIGNUP_ENABLED">, sender = env.EMAIL): boolean {
  return env.SIGNUP_ENABLED !== "false" && Boolean(sender && env.EMAIL_FROM?.trim())
}

export function authConfigured(env: AuthConfigEnv): boolean {
  if (!env.TENANCY || !env.APP_ORIGIN || !env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) return false
  try {
    trustedAuthOrigins(env)
    return true
  } catch {
    return false
  }
}

/** Non-secret configuration answer; presence only, never the values. */
export function authConfig(env: AuthConfigEnv): AuthConfig {
  return {
    slack: Boolean(env.SLACK_CLIENT_ID?.trim() && env.SLACK_REDIRECT_URI?.trim()),
    signup: signupEnabled(env) && authConfigured(env),
  }
}

/** Route GET /api/auth/config, or undefined for every other path. */
export function authConfigRoute(request: Request, env: AuthConfigEnv, url: URL): Response | undefined {
  if (url.pathname !== AUTH_CONFIG_PATH) return undefined
  if (request.method !== "GET") {
    return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "GET" } })
  }
  return Response.json(authConfig(env), { headers: { "cache-control": "no-store" } })
}
