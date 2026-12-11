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
  TENANCY?: unknown
  BETTER_AUTH_SECRET?: string
  APP_ORIGIN?: string
  APP_TRUSTED_ORIGINS?: string
}

export interface AuthConfig {
  /** Slack sign-in has both a client id and a redirect URI. */
  slack: boolean
  /** Sign-up is open unless the deployment turned it off. */
  signup: boolean
}

/** Non-secret configuration answer; presence only, never the values. */
export function authConfig(env: AuthConfigEnv): AuthConfig {
  let authReady = Boolean(env.TENANCY && env.APP_ORIGIN && env.BETTER_AUTH_SECRET && env.BETTER_AUTH_SECRET.length >= 32)
  if (authReady) {
    try {
      trustedAuthOrigins(env)
    } catch {
      authReady = false
    }
  }
  return {
    slack: Boolean(env.SLACK_CLIENT_ID?.trim() && env.SLACK_REDIRECT_URI?.trim()),
    signup: env.SIGNUP_ENABLED !== "false" && authReady,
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
