import { workBackend as backend } from "./blood/api-work"
import { sha256Hex } from "./control-auth"

/**
 * HTTP rate limiting for the admin API.
 *
 * The response contract mirrors `createRateLimitMiddleware` from
 * `@chester-hill-solutions/hono-server`: a 429 with a `RATE_LIMITED` error
 * code and `RateLimit-*` headers. That middleware is Hono-specific and its
 * default store is an in-process Map, so it cannot enforce a limit across
 * Worker isolates. This uses the Cloudflare rate-limit binding instead.
 */

export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

/** Keep in step with the `ratelimits` binding in wrangler.jsonc. */
export const RATE_LIMIT_MAX = 60
export const RATE_LIMIT_WINDOW_SECONDS = 60

/** Cloudflare's authoritative client IP, or a shared unknown bucket. */
export function clientKey(request: Request): string {
  return backend.clientKey(request.headers.get("cf-connecting-ip") ?? "", "", "")
}

// Only verified identities cross this boundary. Do not include bearer material or session secrets.
type Caller =
  | { kind: "operator" | "feedback" }
  | { kind: "apiKey"; apiKey: { tenantID: string; id: string } }
  | { kind: "session"; userID: string }
  | { kind: "branch"; runID: string }

function identity(actor: Caller) {
  switch (actor.kind) {
    case "apiKey": return [actor.kind, actor.apiKey.tenantID, actor.apiKey.id]
    case "session": return [actor.kind, actor.userID]
    case "branch": return [actor.kind, actor.runID]
    default: return [actor.kind]
  }
}

export function rateLimitExceeded(): Response {
  return Response.json(
    {
      error: {
        code: "RATE_LIMITED",
        message: "Too many requests, please try again later.",
      },
    },
    {
      status: 429,
      headers: {
        "RateLimit-Limit": String(RATE_LIMIT_MAX),
        "RateLimit-Remaining": "0",
        "Retry-After": String(RATE_LIMIT_WINDOW_SECONDS),
      },
    },
  )
}

/** Only a positive binding decision admits a request. Tests can inject a local binding. */
export async function enforceRateLimit(
  binding: RateLimitBinding | undefined,
  request: Request,
  ...[scope, actor]: [scope: `auth:${string}` | "provider" | "signup"] |
    [scope: "messages" | "branch-mcp" | "harness-feedback", actor: Caller]
): Promise<Response | undefined> {
  if (!binding) {
    return Response.json({ error: { code: "RATE_LIMIT_UNAVAILABLE", message: "Rate limiting unavailable." } }, {
      status: 503, headers: { "cache-control": "no-store" },
    })
  }
  const callerKey = actor ? "actor:v1:" + await sha256Hex(JSON.stringify(identity(actor))) : clientKey(request)
  const { success } = await binding.limit({ key: `${scope}:${callerKey}` })
  return success ? undefined : rateLimitExceeded()
}
