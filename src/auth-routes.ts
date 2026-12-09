/**
 * Fixed auth dispatcher.
 *
 * Provider work lands in auth-email.ts (AUTH-2) and auth-slack.ts (AUTH-3);
 * this file only decides which provider owns a path, so it never changes when
 * one of them grows.
 */
import { handleEmailAuthRoute } from "./auth-email"
import { handleSlackAuthRoute } from "./auth-slack"
import type { Env } from "./env"

export const AUTH_ROUTE_PREFIX = "/api/auth"

/** Route /api/auth/* to its provider, or undefined for every other path. */
export function authRoute(request: Request, env: Env): Promise<Response> | undefined {
  const pathname = new URL(request.url).pathname
  if (pathname !== AUTH_ROUTE_PREFIX && !pathname.startsWith(`${AUTH_ROUTE_PREFIX}/`)) return undefined
  return pathname === `${AUTH_ROUTE_PREFIX}/slack` || pathname.startsWith(`${AUTH_ROUTE_PREFIX}/slack/`)
    ? handleSlackAuthRoute(request, env)
    : handleEmailAuthRoute(request, env)
}
