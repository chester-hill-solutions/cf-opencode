import { apiKeyPreferencesRoute } from "./api-key-http"
import { asApiKeysDatabase, authenticateApiKey } from "./api-keys"
import { authorizeConversationKey, denialResponse, operatorRequired, operatorTokenNotAllowed, requiredConversationCapability } from "./api-key-scope"
import { revalidateEventStream, type StreamRevalidationFailure } from "./api-key-sse"
import { authenticateRequest, withSessionCookies, type AuthActor } from "./auth-session"
import { browserSessionContext, homeTenantConstraint, selectBrowserAgent } from "./browser-agent-access"
import { browserWorkBoundary } from "./browser-work-scope"
import { safeDecode } from "./conversation-key"
import type { Env } from "./env"
import { browserCreator } from "./recent-request-route"
import type { BrowserQuestionAccess } from "./questions"
import { WORKSPACE_PROJECT_SETUP_INTENT_PATH } from "./workspace-project-setup-report"

/** Handlers receive only the verified decisions they can use. No session secrets or forwarded authority headers. */
export interface ApiAccess {
  githubCI: boolean
  browser: boolean
  questions?: BrowserQuestionAccess
  creatorFor?: (conversation: string) => string
  actor: AuthActor
}
type Next = (access: ApiAccess) => Promise<Response>

function partsOf(url: URL): string[] {
  return url.pathname.split("/").filter(Boolean)
}

function isAgentPreferencesPath(url: URL): boolean {
  const parts = partsOf(url)
  return parts.length === 3 && parts[0] === "api" && parts[1] === "agent" && parts[2] === "preferences"
}

function operatorOnly(url: URL) {
  const parts = partsOf(url)
  return parts[0] === "api" && parts[1] === "conversations" &&
    `/${parts.slice(3).join("/")}` === WORKSPACE_PROJECT_SETUP_INTENT_PATH
}

function isConversationPath(parts: string[]): boolean {
  return parts[0] === "api" && parts[1] === "conversations" && Boolean(parts[2])
}

function isConversationCollection(parts: string[]): boolean {
  return parts[0] === "api" && parts[1] === "conversations" && parts.length === 2
}

function isUsagePath(parts: string[]): boolean {
  return parts[0] === "api" && parts[1] === "usage" && parts.length === 2
}

function isModelsPath(parts: string[]): boolean {
  return parts[0] === "api" && parts[1] === "models" && parts.length === 2
}

function isLimitsPath(parts: string[]): boolean {
  return parts[0] === "api" && parts[1] === "limits" && parts.length === 2
}

function operatorOnlyConversationSuffix(suffix: string[]): boolean {
  const first = suffix[0]
  return first === "recovery" || first === "accounting" || first === "debug" ||
    (first === "runtime" && suffix[1] === "upgrade")
}

function operatorGlobalRoute(url: URL): boolean {
  const parts = partsOf(url)
  if (parts[0] !== "api") return false
  if (["health", "metrics", "leases", "alerts", "settings", "onboarding"].includes(parts[1] ?? "")) {
    return true
  }
  return false
}

function isTenantApiRoute(url: URL): boolean {
  const parts = partsOf(url)
  if (parts[0] !== "api") return false
  return isModelsPath(parts) || isUsagePath(parts) || isLimitsPath(parts) || isConversationCollection(parts)
}

async function conversationApiKeyGuard(
  request: Request,
  url: URL,
  actor: Extract<AuthActor, { kind: "apiKey" }>,
): Promise<Response | undefined> {
  const parts = partsOf(url)
  if (!isConversationPath(parts)) return undefined
  const key = safeDecode(parts[2] ?? "")
  if (!key) return denialResponse({ status: 400, error: "invalid conversation key", code: "invalid_request" })
  const suffix = parts.slice(3)
  if (operatorOnlyConversationSuffix(suffix)) return denialResponse(operatorRequired())
  const capability = await requiredConversationCapability(request, suffix)
  const denial = authorizeConversationKey(key, { scope: actor.principal.scope, capabilities: actor.principal.capabilities }, capability)
  return denial ? denialResponse(denial) : undefined
}

function operatorRestriction(url: URL, parts: string[]): Response | undefined {
  if (isLimitsPath(parts)) return undefined
  if (!isConversationPath(parts)) {
    return isTenantApiRoute(url) ? denialResponse(operatorTokenNotAllowed()) : undefined
  }
  if (operatorOnlyConversationSuffix(parts.slice(3))) return undefined
  // Tenant/conversation routes never admit the operator credential, including
  // unprefixed legacy keys; only explicit operator conversation suffixes do.
  return denialResponse(operatorTokenNotAllowed())
}

function missingCapability(capability: "conversations:read" | "usage:read"): Response {
  return denialResponse({
    status: 403,
    error: "API key lacks the required capability",
    code: "insufficient_capability",
    capability,
  })
}

type TenantRouteKind = "collection" | "usage" | "limits" | "models" | "session"

function tenantRouteKind(parts: string[]): TenantRouteKind | undefined {
  if (isConversationCollection(parts)) return "collection"
  if (isUsagePath(parts)) return "usage"
  if (isLimitsPath(parts)) return "limits"
  if (isModelsPath(parts)) return "models"
  if (parts[0] === "api" && parts[1] === "session") return "session"
  return undefined
}

function tenantRouteCapability(kind: TenantRouteKind, actor: Extract<AuthActor, { kind: "apiKey" }>): Response | undefined {
  if (kind === "collection") {
    return actor.principal.capabilities.includes("conversations:read") ? undefined : missingCapability("conversations:read")
  }
  if (kind === "usage" || kind === "limits") {
    return actor.principal.capabilities.includes("usage:read") ? undefined : missingCapability("usage:read")
  }
  return undefined
}

async function apiKeyTenantRoute(
  request: Request,
  url: URL,
  parts: string[],
  actor: Extract<AuthActor, { kind: "apiKey" }>,
): Promise<Response | undefined> {
  const kind = tenantRouteKind(parts)
  if (!kind) return conversationApiKeyGuard(request, url, actor)
  if (request.method !== "GET") {
    return kind === "models"
      ? Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "GET" } })
      : Response.json({ error: "not found" }, { status: 404 })
  }
  if (kind === "session") return Response.json({ error: "Browser session required." }, { status: 400 })
  return tenantRouteCapability(kind, actor)
}

async function restrictions(request: Request, url: URL, actor: AuthActor): Promise<Response | undefined> {
  const parts = partsOf(url)
  if (operatorOnly(url) || operatorGlobalRoute(url)) {
    if (actor.kind === "operator") return undefined
    return Response.json({ error: "operator authorization required", code: "operator_required" }, { status: 403 })
  }
  if (actor.kind === "operator") return operatorRestriction(url, parts)
  if (actor.kind === "apiKey") return apiKeyTenantRoute(request, url, parts, actor)
  return undefined
}

function streamRevalidator(
  request: Request,
  env: Env,
  url: URL,
  actor: AuthActor,
): (() => Promise<StreamRevalidationFailure | undefined>) | undefined {
  if (actor.kind !== "apiKey" || request.method !== "GET") return undefined
  const parts = partsOf(url)
  if (!isConversationPath(parts)) return undefined
  if (parts.slice(3).join("/") !== "events") return undefined
  const key = safeDecode(parts[2] ?? "") ?? ""
  return async () => {
    if (!env.TENANCY) return { code: "api_keys_unavailable", message: "API key store is unavailable" }
    try {
      const auth = await authenticateApiKey(asApiKeysDatabase(env.TENANCY), actor.token)
      if (!auth.ok) {
        return {
          code: auth.reason === "revoked" ? "api_key_revoked" : "api_key_invalid",
          message: "API key is no longer valid",
        }
      }
      if (auth.key.id !== actor.apiKey.id) {
        return { code: "api_key_invalid", message: "API key identity changed" }
      }
      const denial = authorizeConversationKey(key, auth.principal, "conversations:read")
      return denial ? { code: denial.code, message: denial.error } : undefined
    } catch {
      return { code: "api_keys_unavailable", message: "API key store is unavailable" }
    }
  }
}

async function preConversationRoute(request: Request, env: Env, url: URL, actor: AuthActor): Promise<Response | undefined> {
  // Account discovery and switching must still work when the previous selection is revoked.
  if (url.pathname === "/api/session" && request.method === "GET") return browserSessionContext(env, actor)
  if (url.pathname === "/api/session/agent") return selectBrowserAgent(request, env, actor)
  if (actor.kind === "apiKey" && isAgentPreferencesPath(url)) {
    return apiKeyPreferencesRoute(request, env, url, actor)
  }
  return undefined
}

async function dispatch(request: Request, env: Env, url: URL, { actor, next }: { actor: AuthActor; next: Next }): Promise<Response> {
  const denied = await restrictions(request, url, actor)
  if (denied) return denied
  const early = await preConversationRoute(request, env, url, actor)
  if (early) return early
  const questions = await browserWorkBoundary(request, env, url, actor)
  if (questions instanceof Response) return questions
  const creatorFor = actor.kind === "session" ? (key: string) => browserCreator(env, actor, key) : undefined
  const response = await next({
    githubCI: actor.kind === "session" || actor.kind === "operator",
    browser: actor.kind === "session",
    questions,
    creatorFor,
    actor,
  })
  const revalidate = streamRevalidator(request, env, url, actor)
  return revalidate ? revalidateEventStream(response, revalidate) : response
}

/** Only the main API enters here. Signed ingress and account bootstrap retain their own authentication. */
export async function withApiAccess(request: Request, env: Env, url: URL, next: Next): Promise<Response> {
  const auth = await authenticateRequest(request, env, { tenantID: homeTenantConstraint(url) })
  const response = auth.ok ? withSessionCookies(await dispatch(request, env, url, { actor: auth.actor, next }), auth.actor) : auth.response
  if (url.pathname === "/api/recent-requests") response.headers.set("cache-control", "private, no-store")
  return response
}
