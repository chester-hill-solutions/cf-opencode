/**
 * Public auth configuration.
 *
 * The browser needs two non-secret facts before it renders a sign-in form:
 * whether Slack sign-in is configured, and whether account creation is open.
 * This route answers only those booleans. It never mints OAuth state or echoes
 * a client id, redirect URI, secret or any other configuration value.
 */
import { authPlans, secretLengthAccepted } from "./blood/api-auth-config"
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
  return authPlans.signup.every(step => {
    switch (step) {
      case "enabled": return env.SIGNUP_ENABLED !== authPlans.disabled
      case "sender": return Boolean(sender)
      case "from": return Boolean(env.EMAIL_FROM?.trim())
    }
  })
}

export function authConfigured(env: AuthConfigEnv): boolean {
  return authPlans.configured.every(step => {
    switch (step) {
      case "database": return Boolean(env.TENANCY)
      case "origin": return Boolean(env.APP_ORIGIN)
      case "secret": return Boolean(env.BETTER_AUTH_SECRET)
      case "length": return secretLengthAccepted((env.BETTER_AUTH_SECRET as string).length)
      case "trusted":
        try {
          trustedAuthOrigins(env)
          return true
        } catch {
          return false
        }
    }
  })
}

/** Non-secret configuration answer; presence only, never the values. */
export function authConfig(env: AuthConfigEnv): AuthConfig {
  return {
    slack: authPlans.public.slack.every(step => Boolean(
      step === "client" ? env.SLACK_CLIENT_ID?.trim() : env.SLACK_REDIRECT_URI?.trim(),
    )),
    signup: authPlans.public.signup.every(step => step === "signup" ? signupEnabled(env) : authConfigured(env)),
  }
}

/** Route GET /api/auth/config, or undefined for every other path. */
export function authConfigRoute(request: Request, env: AuthConfigEnv, url: URL): Response | undefined {
  if (url.pathname !== AUTH_CONFIG_PATH) return undefined
  if (request.method !== authPlans.method) return Response.json(authPlans.failure.body, authPlans.failure.init)
  return Response.json(authConfig(env), authPlans.success)
}
