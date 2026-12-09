/**
 * Email + password provider routes.
 *
 * This is the seam AUTH-2 extends (verification, reset, invitations). It
 * already serves Better Auth's own /api/auth/* endpoints, so sign-up and
 * sign-in work, and it owns the two policies that must hold for every flow:
 * post-login redirects are sanitized before Better Auth sees them, and every
 * new session gets its tenant binding written.
 */

import { safePostLoginRedirectPath } from "@chester-hill-solutions/auth/redirect"
import { createAuth } from "./auth"
import { ensureSessionBinding } from "./auth-session"
import type { Env } from "./env"
import { logEvent } from "./log"

/** Fields Better Auth may redirect to after a flow. */
const REDIRECT_FIELDS = ["callbackURL", "redirectTo", "errorCallbackURL", "newUserCallbackURL"] as const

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

export async function handleEmailAuthRoute(request: Request, env: Env): Promise<Response> {
  const auth = createAuth(env, {
    onSessionCreated: async (session) => {
      // A failed binding leaves the session usable for non-tenant routes but
      // tenant routes stay closed; it must not fail the sign-in itself.
      await ensureSessionBinding(env, session).catch(() => logEvent("auth.binding.failed"))
    },
  })
  return auth.handler(await sanitizeRedirects(request))
}
