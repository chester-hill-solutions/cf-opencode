import { boundApiRequest } from "./request-body"
import type { Env } from "./env"
import type { PermissionRequest } from "./conversation"
import { providerChannel, providerIngressError, providerPath } from "./provider-channel/routes"
import { messageRoute, slackIntakeRoute } from "./index-messages"
import { PERMISSION_FEEDBACK_MAX, type BrowserQuestionAccess } from "./questions"
import { annotate, traceId } from "./telemetry"
import { checkAlerts } from "./alert-scheduling"
import { recoveryRequest } from "./recovery"
import { MODEL_CATALOG, recommendModel } from "./models"
import { handleSlackIngress } from "./slack-ingress"
import { GITHUB_LOGIN_KEY, GITHUB_TOKEN_KEY, archiveKeyId, legacySettings, seedAgent, workspaceID } from "./vault"
import { encryptBytes } from "./archive-crypto"
import { deriveWorkspaceKey } from "@chester-hill-solutions/vault/core"
import { isOnboardingProxyPath } from "./onboarding"
import { validateOpencodeKey } from "./opencode-key-validation"
import { logEvent } from "./log"
import { authRoute } from "./auth-routes"
import { authConfigRoute } from "./auth-config"
import { identityHealth } from "./identity-health"
import { workRunTransferRoute } from "./work-run-transfer-route"
import { homeTenantConstraint, browserSessionContext, selectBrowserAgent } from "./browser-agent-access"
import { browserWorkBoundary, indexBrowserBranch } from "./browser-work-scope"
import {
  authenticateRequest,
  withSessionCookies,
  type AuthActor,
} from "./auth-session"
import { enforceRateLimit } from "./rate-limit"
import { encryptionRequired, plaintextArchivesAllowed } from "./archive-policy"
import { parseObjectJson } from "./http-json"
import { handleCheckCollectorRequest } from "./workspace-check-collector"
import { WORKSPACE_PROJECT_SETUP_INTENT_PATH } from "./workspace-project-setup-report"
import { WORKSPACE_GITHUB_CI_AUTHORITY_HEADER, WORKSPACE_GITHUB_CI_PATH } from "./workspace-github-ci"
import {
  alertsRoute, conversationInteractionsRoute, conversationStub, decodePathSegments, isConversationInteractionRequest, KEY_PATTERN, safeDecode, settingsDo, turnReadRoute,
} from "./worker-routes"
import { mcpRoute } from "./mcp"
import { branchMcpRoute } from "./branch-mcp"
import { onboardingRoute } from "./onboarding-github-token"
import { webhookIngress, webhookPrefix } from "./automation-webhook-route"
import { GITHUB_REVIEW_DELIVERY_PATH, handleGitHubReviewWebhook } from "./github-review-webhook"
import { TICKET_INTAKE_ADMISSION_PATH, TICKET_INTAKE_CONVERSATION, TICKET_INTAKE_WEBHOOK_PATH } from "./ticket-intake"
import { agentToolRoute, isAgentToolRoute } from "./agent-tool-route"
import { handleTicketWebhook } from "./ticket-intake-webhook"
import { HARNESS_FEEDBACK_REPORT_PATH, HARNESS_FEEDBACK_WEBHOOK_PATH } from "./harness-feedback-contract"
import { harnessFeedbackRoute } from "./harness-feedback-routes"
import { WORKSPACE_ACCESS_MIGRATE_PATH, WORKSPACE_CONNECT_PATH } from "./workspace-access"
import { workspaceConnectPage } from "./workspace-access-ingress"
import { tenancyAdminRoute } from "./tenancy-admin"
import { accountStateKey } from "./tenancy"

export { Conversation } from "./conversation"
export { Settings } from "./settings-do"
export { BrokerEgress } from "./provider-channel/broker-egress"
export { ProviderEgress } from "./provider-egress-entrypoint"
export { WorkspaceEgress } from "./workspace-egress-entrypoint"

// Tenancy-namespaced keys can exceed 128 chars: `tenant:{64}:agent:{64}:{legacy}`
// where legacy is a Slack `channel:thread` pair (thread_ts has a dot).
// Keep the cap generous but finite. `:` separates segments, `.` appears in thread timestamps.
/** Decode and validate path segments before forwarding them to the container. */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === "/health") return new Response("ok")
    if (url.pathname.startsWith("/api/check-collector/")) return handleCheckCollectorRequest(request, env, url.pathname)
    if (url.pathname === HARNESS_FEEDBACK_REPORT_PATH || url.pathname === HARNESS_FEEDBACK_WEBHOOK_PATH) return harnessFeedbackRoute(request, env, ctx)
    if (url.pathname === TICKET_INTAKE_WEBHOOK_PATH) return handleTicketWebhook(request, {
      master: env.TICKET_INTAKE_WEBHOOK_KEY,
      repository: env.TICKET_INTAKE_REPOSITORY,
      forward: (intake) => conversationStub(env, ticketIntakeConversation(env)).fetch(`https://conversation${TICKET_INTAKE_ADMISSION_PATH}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(intake),
      }),
    })
    if (url.pathname.startsWith("/api/webhooks/github/")) return handleGitHubReviewWebhook(request, {
      master: env.GITHUB_REVIEW_WEBHOOK_KEY,
      forward: (key, delivery) => conversationStub(env, key).fetch(`https://conversation${GITHUB_REVIEW_DELIVERY_PATH}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(delivery),
      }),
    })

    // GitHub redirects the browser here without our bearer token; the OAuth
    // state value is the credential, and it is single-use.
    if (url.pathname === "/api/onboarding/github/callback") {
      return handleGithubCallback(request, env, url)
    }

    if (API_OR_MCP.test(url.pathname)) {
      const input = await boundApiRequest(request)
      if (input instanceof Response) return providerIngressError(url, input)
      return apiRoute(input, env, url, ctx)
    }

    return publicIngress(request, env, ctx, url)
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(checkAlerts(env))
  },
}

function publicIngress(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  return url.pathname.startsWith(`${WORKSPACE_CONNECT_PATH}/`)
    ? workspaceConnectPage(request, env, url) : handleSlackIngress(request, env, ctx, url)
}

/** One configured conversation owns triage; an invalid override falls back rather than 500s. */
function ticketIntakeConversation(env: Env): string {
  const configured = env.TICKET_INTAKE_CONVERSATION
  return configured && KEY_PATTERN.test(configured) ? configured : TICKET_INTAKE_CONVERSATION
}

/**
 * Conversation DO handle that carries the key with every call. The DO checks
 * this forwarded value against its canonical id name before routing or seeding.
 */
const API_OR_MCP = new RegExp("^(?:/v1(?:/|$)|/api/|/mcp(?:/branches)?$)")

function isManualAdmission(parts: string[]): boolean {
  return parts[1] === "conversations" && (parts[3] === "messages" ||
    ["workspace/automation/run", "workspace/review/restore", WORKSPACE_PROJECT_SETUP_INTENT_PATH.slice(1), WORKSPACE_GITHUB_CI_PATH.slice(1)].includes(parts.slice(3).join("/")))
}

function isProjectSetupOperatorPath(url: URL): boolean {
  const parts = url.pathname.split("/").filter(Boolean)
  return parts[0] === "api" && parts[1] === "conversations" && `/${parts.slice(3).join("/")}` === WORKSPACE_PROJECT_SETUP_INTENT_PATH
}

async function apiRoute(request: Request, env: Env, url: URL, ctx: ExecutionContext): Promise<Response> {
  if (providerPath.test(url.pathname)) return providerChannel(request, env, url)
  if (isAgentToolRoute(url.pathname)) return agentToolRoute(request, env)
  if (url.pathname.startsWith(webhookPrefix)) return webhookIngress(request, env, url)
  if (url.pathname === "/mcp/branches") return branchMcpRoute(request, env, ctx)
  const account = accountRoute(request, env, url)
  if (account) return account
  const mcp = url.pathname === "/mcp" ? await mcpRoute(request, env, ctx) : undefined
  if (mcp) return mcp
  const tenancy = await tenancyAdminRoute(request, env, url)
  if (tenancy) return tenancy
  return authorizedApi(request, env, url, ctx)
}

/** Public sign-in configuration, then endpoints that apply their own authorization. */
function accountRoute(request: Request, env: Env, url: URL) {
  return authConfigRoute(request, env, url) ?? authRoute(request, env) ?? workRunTransferRoute(request, env, url.pathname)
}

/**
 * Session-aware entry to the main API table: bearer (CLI, MCP, admin) and
 * browser-session requests both arrive here, and the session's refreshed
 * cookies are merged into whatever the table returns.
 */
async function authorizedApi(request: Request, env: Env, url: URL, ctx: ExecutionContext): Promise<Response> {
  const auth = await authenticateRequest(request, env, { tenantID: homeTenantConstraint(url) })
  if (!auth.ok) return auth.response
  if (isProjectSetupOperatorPath(url) && (auth.actor.kind !== "bearer" || auth.actor.token !== "api")) {
    return Response.json({ error: "operator authorization required" }, { status: 403 })
  }
  if (auth.actor.kind === "bearer" && auth.actor.token === "mcp" && restrictedInteraction(request, url)) {
    return Response.json({ error: "unauthorized" }, { status: 401 })
  }
  const response = url.pathname === "/api/session" && request.method === "GET"
    ? await browserSessionContext(env, auth.actor)
    : await handleScopedApi(request, env, url, { ctx, actor: auth.actor })
  return withSessionCookies(response, auth.actor)
}

function restrictedInteraction(request: Request, url: URL) {
  return isConversationInteractionRequest(request, url) ||
    (request.method === "DELETE" && url.pathname.split("/").filter(Boolean).slice(3).join("/") === "workspace/automation")
}

async function handleScopedApi(request: Request, env: Env, url: URL, { ctx, actor }: { ctx: ExecutionContext; actor: AuthActor }): Promise<Response> {
  if (url.pathname === "/api/session/agent") return selectBrowserAgent(request, env, actor)
  const scoped = await browserWorkBoundary(request, env, url, actor)
  if (scoped instanceof Response) return scoped
  return handleApi(request, env, url, { ctx, githubCI: workReviewAuthority(actor), browser: actor.kind === "session", questions: scoped })
}

function workReviewAuthority(actor: AuthActor): boolean { return actor.kind === "session" || actor.token === "api" }

function workspaceForwardHeaders(method: string, kind: string | undefined, githubCI: boolean): Record<string, string> {
  const headers: Record<string, string> = {}
  if (method !== "GET" && method !== "HEAD") headers["content-type"] = "application/json"
  if (kind === "review" && githubCI) headers[WORKSPACE_GITHUB_CI_AUTHORITY_HEADER] = "1"
  return headers
}

async function workspaceAccessMigrationRoute(request: Request, suffix: string[], conversation: { fetch(input: string, init?: RequestInit): Promise<Response> }): Promise<Response | undefined> {
  if (suffix.join("/") !== "workspace-access/migrate" || request.method !== "POST") return undefined
  return conversation.fetch(`https://conversation${WORKSPACE_ACCESS_MIGRATE_PATH}`, { method: "POST" })
}

async function routeScopedApiOperations(request: Request, suffix: string[], conversation: { fetch(input: string, init?: RequestInit): Promise<Response> }, options: { record(): void; browser: boolean; questions?: BrowserQuestionAccess }): Promise<Response | undefined> {
  return await conversationInteractionsRoute(request, suffix, conversation, options) ??
    await workMessageReplayRoute(request, suffix, conversation, options.browser) ??
    await workspaceAccessMigrationRoute(request, suffix, conversation) ?? nativeCheckGrantRevokeRoute(request, suffix, conversation)
}

async function workMessageReplayRoute(request: Request, suffix: string[], conversation: { fetch(input: string, init?: RequestInit): Promise<Response> }, browser: boolean): Promise<Response | undefined> {
  if (suffix.join("/") !== "messages/replay") return undefined
  if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
  return messageRoute(request, conversation, undefined, { replayOnly: true, browser })
}

async function nativeCheckGrantRevokeRoute(request: Request, suffix: string[], conversation: { fetch(input: string, init?: RequestInit): Promise<Response> }): Promise<Response | undefined> {
  if (suffix.length !== 3 || suffix[0] !== "native-check" || suffix[1] !== "grant" || suffix[2] !== "revoke") return undefined
  if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
  if (Object.keys(parsed.value).length !== 1 || typeof parsed.value.turnID !== "string") {
    return Response.json({ error: "turnID is required" }, { status: 400 })
  }
  return conversation.fetch("https://conversation/native-check/grant/revoke", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(parsed.value),
  })
}

/** HTTP/SSE adapter: any client can drive a conversation. */
/** An absent note is allowed; a malformed or oversized one is not. */
function denialNote(value: unknown): { ok: true; message?: string } | { ok: false } {
  if (value === undefined) return { ok: true }
  if (typeof value !== "string" || value.length > PERMISSION_FEEDBACK_MAX) return { ok: false }
  return { ok: true, ...(value ? { message: value } : {}) }
}

/** Accept one supported decision and its optional denial note. */
function permissionBody(value: unknown): ({ decision: PermissionRequest["decision"] } & { message?: string }) | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "decision is required" }
  const { decision, message } = value as { decision?: unknown; message?: unknown }
  if (decision !== "once" && decision !== "always" && decision !== "reject") {
    return { error: "decision is required" }
  }
  const note = denialNote(message)
  if (!note.ok) return { error: `message must be at most ${PERMISSION_FEEDBACK_MAX} characters` }
  return { decision, ...(note.message ? { message: note.message } : {}) }
}

/** `POST .../permissions/:id`: validate one decision and forward it with any denial note. */
async function permissionRoute(
  conversation: { fetch(input: string, init?: RequestInit): Promise<Response> },
  request: Request,
  rawID: string | undefined,
  record: () => void,
): Promise<Response> {
  const requestID = safeDecode(rawID ?? "")
  if (!requestID) return Response.json({ error: "invalid request id" }, { status: 400 })
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
  const body = permissionBody(parsed.value)
  if ("error" in body) return Response.json({ error: body.error }, { status: 400 })
  record()
  const res = await conversation.fetch("https://conversation/permission", {
    method: "POST",
    body: JSON.stringify({ requestID, ...body } satisfies PermissionRequest),
  })
  return new Response(res.body, { status: res.status, headers: res.headers })
}

async function handleApi(
  request: Request,
  env: Env,
  url: URL,
  { ctx, githubCI, browser, questions }: { ctx: ExecutionContext; githubCI: boolean; browser: boolean; questions?: BrowserQuestionAccess },
): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean) // api, ...

  // Message creation is the cost-driving endpoint; keep it behind the
  // per-client rate limit before any container work is scheduled.
  if (request.method === "POST" && isManualAdmission(parts)) {
    const limited = await enforceRateLimit(env.API_RATE_LIMIT, request, "messages")
    if (limited) return limited
  }

  if (parts[1] === "health" && request.method === "GET") {
    return healthCheck(env)
  }

  if (parts[1] === "usage" && request.method === "GET") {
    const [today, settings] = await Promise.all([
      settingsDo(env, "/usage/today"),
      settingsDo(env, "/get"),
    ])
    const usage = (await today.json()) as Record<string, unknown>
    const current = (await settings.json()) as { dailyBudgetUSD?: number }
    return Response.json({ ...usage, budgetUSD: current.dailyBudgetUSD ?? 0 })
  }

  if (parts[1] === "metrics" && request.method === "GET") {
    return settingsDo(env, `/metrics${url.search}`)
  }

  if (parts[1] === "leases" && request.method === "GET") {
    return settingsDo(env, "/leases")
  }

  if (parts[1] === "alerts" && parts[2] === "check" && request.method === "POST") {
    return checkAlerts(env)
  }

  const alerts = alertsRoute(settingsDo.bind(null, env), url, parts, request)
  if (alerts) return alerts

  if (parts[1] === "models" && request.method === "GET") {
    return Response.json({ models: MODEL_CATALOG, recommended: recommendModel().ref })
  }

  if (parts[1] === "settings") {
    const settings = legacySettings(env)
    if (request.method === "GET") return settings.fetch("https://settings/get")
    if (request.method === "PUT" || request.method === "POST") {
      const parsed = await parseObjectJson(request)
      if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
      return settings.fetch("https://settings/put", {
        method: "POST",
        body: JSON.stringify(parsed.value),
      })
    }
    return Response.json({ error: "not found" }, { status: 404 })
  }

  if (parts[1] === "onboarding") return onboardingRoute({ request, env, url, parts, fallback: handleOnboarding })

  if (parts[1] === "conversations" && parts.length === 2 && request.method === "GET") {
    return settingsDo(env, "/conversations")
  }

  if (parts[0] !== "api" || parts[1] !== "conversations" || !parts[2]) {
    return Response.json({ error: "not found" }, { status: 404 })
  }
  const key = safeDecode(parts[2])
  if (!key || !KEY_PATTERN.test(key)) {
    return Response.json({ error: "invalid conversation key" }, { status: 400 })
  }
  annotate({ "conversation.key": key, "http.route": `/api/conversations/{key}/${suffixLabel(parts)}` })
  const recordConversation = () =>
    ctx.waitUntil(settingsDo(env, "/conversations", { key }).catch(() => undefined))

  const suffix = parts.slice(3)
  if (suffix.length === 1 && suffix[0] === "slack-intake") return slackIntakeRoute(request, env, key)
  const conversation = conversationStub(env, key)
  const scopedOperation = await routeScopedApiOperations(request, suffix, conversation, { record: recordConversation, browser, questions })
  if (scopedOperation) return scopedOperation
  if (suffix.length === 2 && suffix[0] === "workspace" && ["profile", "discard"].includes(suffix[1]!)) {
    const allowed = suffix[1] === "profile" ? ["GET", "PUT"] : ["GET", "POST"]
    if (!allowed.includes(request.method)) return new Response("method not allowed", { status: 405, headers: { allow: allowed.join(", ") } })
    return conversation.fetch(`https://conversation/workspace/${suffix[1]}${url.search}`, { method: request.method,
      ...(request.method === "GET" ? {} : { headers: { "content-type": "application/json" }, body: request.body }) })
  }
  if (suffix.length === 2 && suffix[0] === "providers" && suffix[1] === "repair") {
    if (request.method !== "GET" && request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "GET, POST" } })
    return conversation.fetch(`https://conversation/providers/repair${url.search}`, { method: request.method,
      ...(request.method === "POST" ? { headers: { "content-type": "application/json" }, body: request.body } : {}) })
  }

  if (suffix[0] === "workspace" && ["automation", "checks", "publish", "review", "sync"].includes(String(suffix[1]))) {
    // The DO applies operation-specific schemas and tighter payload limits.
    const response = await conversation.fetch(`https://conversation/${suffix.join("/")}${suffix[1] === "review" ? url.search : ""}`, {
      method: request.method, headers: workspaceForwardHeaders(request.method, suffix[1], githubCI), body: request.body,
    })
    if (suffix[1] === "automation" && request.method === "PUT" && response.ok) recordConversation()
    return response
  }

  if (suffix.length === 2 && suffix[0] === "workspace" && suffix[1] === "repository") {
    if (request.method !== "GET" && request.method !== "PUT") {
      return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "GET, PUT" } })
    }
    if (request.method === "GET") return conversation.fetch("https://conversation/workspace/repository")
    const parsed = await parseObjectJson(request)
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
    return indexBrowserBranch(env, key, browser, await conversation.fetch("https://conversation/workspace/repository", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(parsed.value),
    }))
  }

  if (suffix.length === 2 && suffix[0] === "workspace" && suffix[1] === "preflight") {
    if (request.method !== "GET") {
      return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "GET" } })
    }
    // Inspection must not register a conversation or admit execution.
    return conversation.fetch("https://conversation/workspace/preflight")
  }

  if (suffix.length === 1 && suffix[0] === "recovery") {
    if (request.method === "GET") {
      // Passive recovery inspection must not register the conversation.
      return conversation.fetch("https://conversation/recovery")
    }
    if (request.method === "POST") {
      const parsed = await parseObjectJson(request)
      if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
      const recovery = recoveryRequest(parsed.value)
      if (!recovery) return Response.json({ error: "action and SHA-256 expectedSnapshotID are required" }, { status: 400 })
      const response = await conversation.fetch("https://conversation/recovery", {
        method: "POST",
        body: JSON.stringify(recovery),
      })
      return new Response(response.body, { status: response.status, headers: response.headers })
    }
    return Response.json({ error: "method not allowed" }, { status: 405 })
  }

  if (suffix.length === 2 && suffix[0] === "accounting" && suffix[1] === "cutover") {
    if (request.method === "GET") {
      // Read-only planning must not create/update the conversation registry.
      return conversation.fetch("https://conversation/accounting/cutover")
    }
    if (request.method === "POST") {
      const parsed = await parseObjectJson(request)
      if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
      const expectedPlanID = parsed.value.expectedPlanID
      if (typeof expectedPlanID !== "string" || !/^[a-f0-9]{64}$/.test(expectedPlanID)) {
        return Response.json({ error: "expectedPlanID must be a SHA-256 plan id" }, { status: 400 })
      }
      const response = await conversation.fetch("https://conversation/accounting/cutover", {
        method: "POST",
        body: JSON.stringify({ expectedPlanID }),
      })
      if (response.ok) recordConversation()
      return new Response(response.body, { status: response.status, headers: response.headers })
    }
    return Response.json({ error: "method not allowed" }, { status: 405 })
  }

  if (suffix.length === 2 && suffix[0] === "accounting" && suffix[1] === "reconciliation") {
    if (request.method === "GET") {
      const kind = url.searchParams.get("kind")
      if (kind !== "observed_actual" && kind !== "acknowledged_unknown") {
        return Response.json({ error: "kind must be observed_actual or acknowledged_unknown" }, { status: 400 })
      }
      return conversation.fetch(`https://conversation/accounting/reconciliation?kind=${kind}`)
    }
    if (request.method === "POST") {
      const parsed = await parseObjectJson(request)
      if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
      const response = await conversation.fetch("https://conversation/accounting/reconciliation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(parsed.value),
      })
      if (response.ok) recordConversation()
      return new Response(response.body, { status: response.status, headers: response.headers })
    }
    return Response.json({ error: "method not allowed" }, { status: 405 })
  }

  if (suffix.length === 2 && suffix[0] === "runtime" && suffix[1] === "upgrade") {
    if (request.method === "GET") return conversation.fetch("https://conversation/runtime/upgrade")
    if (request.method === "POST") {
      const parsed = await parseObjectJson(request)
      if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
      if (Object.keys(parsed.value).length !== 1 || typeof parsed.value.expectedPlanID !== "string" ||
        !/^[a-f0-9]{64}$/.test(parsed.value.expectedPlanID)) {
        return Response.json({ error: "expectedPlanID must be a SHA-256 plan id" }, { status: 400 })
      }
      const response = await conversation.fetch("https://conversation/runtime/upgrade", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedPlanID: parsed.value.expectedPlanID }),
      })
      if (response.ok) recordConversation()
      return new Response(response.body, { status: response.status, headers: response.headers })
    }
    return Response.json({ error: "method not allowed" }, { status: 405 })
  }

  if (request.method === "POST" && suffix.length === 1 && suffix[0] === "messages") {
    return messageRoute(request, conversation, recordConversation, { browser })
  }
  if (request.method === "GET" && suffix.length === 1 && suffix[0] === "events") {
    recordConversation()
    const headers = new Headers({ accept: "text/event-stream" })
    const lastEventID = request.headers.get("last-event-id")
    if (lastEventID !== null) headers.set("last-event-id", lastEventID)
    return conversation.fetch("https://conversation/events", {
      headers,
    })
  }

  const turnRead = request.method === "GET" ? turnReadRoute(conversation, suffix, recordConversation) : undefined
  if (turnRead) return turnRead

  if (request.method === "GET" && suffix.length === 1 && suffix[0] === "context") {
    recordConversation()
    return conversation.fetch("https://conversation/context")
  }

  if (request.method === "GET" && suffix.length === 1 && suffix[0] === "debug") {
    recordConversation()
    return conversation.fetch("https://conversation/debug")
  }

  if (request.method === "GET" && suffix.join("/") === "debug/messages") {
    recordConversation()
    return conversation.fetch("https://conversation/debug/messages")
  }

  if (request.method === "GET" && suffix.join("/") === "debug/providers") {
    return conversation.fetch("https://conversation/debug/providers")
  }

  if (request.method === "POST" && suffix.join("/") === "debug/snapshot/invalidate") {
    recordConversation()
    return conversation.fetch("https://conversation/debug/snapshot/invalidate", { method: "POST" })
  }

  if (request.method === "POST" && suffix.length === 1 && suffix[0] === "recycle") {
    recordConversation()
    return conversation.fetch(`https://conversation/recycle${url.search}`, { method: "POST" })
  }

  if (request.method === "DELETE" && suffix.length === 0) {
    recordConversation()
    const res = await conversation.fetch("https://conversation/delete", { method: "DELETE" })
    if (res.ok) await settingsDo(env, "/conversations/delete", { key }).catch(() => undefined)
    return res
  }

  if (request.method === "GET" && suffix.length === 0) {
    recordConversation()
    return conversation.fetch("https://conversation/state")
  }

  if (request.method === "POST" && suffix.length === 2 && suffix[0] === "permissions") {
    return permissionRoute(conversation, request, suffix[1], recordConversation)
  }

  return Response.json({ error: "not found" }, { status: 404 })
}

// ------------------------------------------------------------------ onboarding

const GITHUB_AUTHORIZE = "https://github.com/login/oauth/authorize"
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token"
const GITHUB_USER_URL = "https://api.github.com/user"
/** The conversation DO whose container performs provider onboarding. */
const ONBOARDING_KEY = "onboarding"

export async function handleOnboarding(
  request: Request,
  env: Env,
  url: URL,
  parts: string[],
): Promise<Response> {
  const section = parts[2]

  if (section === "status" && request.method === "GET") {
    const settings = (await (await settingsDo(env, "/get")).json()) as {
      onboarding?: Record<string, unknown>
      workspaceRepo?: string
      workspaceBranch?: string
      model?: string
    }
    const secrets = (await (await settingsDo(env, "/secrets")).json().catch(() => ({}))) as {
      keys?: string[]
    }
    const keys = secrets.keys ?? []
    return Response.json({
      configured: {
        github: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
        vault: Boolean(env.VAULT_MASTER_KEY),
      },
      onboarding: settings.onboarding ?? {},
      workspace: {
        repo: settings.workspaceRepo ?? "",
        branch: settings.workspaceBranch ?? "main",
      },
      model: settings.model ?? "",
      secrets: {
        github: keys.includes(GITHUB_TOKEN_KEY),
      },
    })
  }

  // Provider onboarding is proxied into the conversation container, where
  // OpenCode owns the OAuth attempt and the live model catalogue. Only the
  // wizard's own endpoints are reachable; control-plane routes are internal.
  if (section === "opencode") {
    const path = decodePathSegments(parts.slice(3))
    if (!path || !isOnboardingProxyPath(path, request.method)) {
      return Response.json({ error: "not found" }, { status: 404 })
    }
    if (request.method === "POST" && path.startsWith("/integrations/")) {
      const parsed = await parseObjectJson(request.clone())
      if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
      if (path === "/integrations/opencode/connect/key") {
        const validation = await validateOpencodeKey(parsed.value.key)
        if (!validation.ok) return Response.json({ error: validation.error, code: validation.code }, { status: validation.status })
      }
    }
    const conversation = conversationStub(env, ONBOARDING_KEY)
    const body =
      request.method === "GET" || request.method === "HEAD" ? undefined : await request.text()
    const res = await conversation.fetch(`https://conversation/onboarding${path}`, {
      method: request.method,
      ...(body === undefined ? {} : { body }),
    })
    const headers = new Headers(res.headers)
    headers.delete("content-encoding")
    headers.delete("content-length")
    return new Response(res.body, { status: res.status, headers })
  }

  if (section === "reset" && request.method === "POST") {
    const conversation = conversationStub(env, ONBOARDING_KEY)
    const res = await conversation.fetch("https://conversation/reset", { method: "POST" })
    return new Response(res.body, { status: res.status, headers: res.headers })
  }

  if (section === "github" && parts[3] === "start" && request.method === "GET") {
    if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
      return Response.json(
        { error: "GitHub OAuth is not configured", configured: false },
        { status: 503 },
      )
    }
    const state = crypto.randomUUID().replace(/-/g, "")
    await settingsDo(env, "/oauth-state", { state })
    const redirect = `${url.origin}/api/onboarding/github/callback`
    const authorize = new URL(GITHUB_AUTHORIZE)
    authorize.searchParams.set("client_id", env.GITHUB_CLIENT_ID)
    authorize.searchParams.set("redirect_uri", redirect)
    authorize.searchParams.set("scope", "repo read:user")
    authorize.searchParams.set("state", state)
    return Response.json({ url: authorize.toString(), redirect })
  }

  if (section === "github" && parts[3] === "disconnect" && request.method === "POST") {
    await settingsDo(env, "/secrets/delete", { key: GITHUB_TOKEN_KEY })
    await settingsDo(env, "/secrets/delete", { key: GITHUB_LOGIN_KEY })
    await settingsDo(env, "/onboarding", { githubConnectedAt: undefined, githubLogin: undefined })
    return Response.json({ ok: true })
  }

  // Persist the account state (OpenCode config + credentials) so every new
  // conversation starts already connected.
  if (section === "finish" && request.method === "POST") {
    // The wizard disables Finish without a provider; enforce it on the server
    // too, since the API is reachable directly.
    const current = (await (await settingsDo(env, "/get")).json()) as {
      onboarding?: { opencodeConnectedAt?: number }
    }
    if (!current.onboarding?.opencodeConnectedAt) {
      const conversation = conversationStub(env, ONBOARDING_KEY)
      // Ask the owning runtime for a small serialized status, rather than
      // parsing a forwarded (possibly compressed) provider response across DOs.
      const status = await conversation.fetch("https://conversation/provider-status")
      if (!status.ok) {
        return Response.json(
          { error: "provider status unavailable", retryable: true },
          { status: 503 },
        )
      }
      const body = (await status.json()) as { connected?: boolean }
      if (body.connected !== true) {
        return Response.json({ error: "connect a provider before finishing" }, { status: 400 })
      }
    }

    let snapshot = false
    // The account snapshot carries provider credentials. Without a vault key it
    // is skipped rather than written to R2 in plaintext; the next conversation
    // simply reconnects the provider.
    if (encryptionRequired(env)) {
      logEvent("onboarding.snapshot.skipped", { reason: "vault_key_missing" })
    } else {
      try {
        const conversation = conversationStub(env, ONBOARDING_KEY)
        const res = await conversation.fetch("https://conversation/onboarding/state-checkpoint")
        if (res.ok) {
          const bytes = await res.arrayBuffer()
          if (bytes.byteLength > 0) {
            const master = env.VAULT_MASTER_KEY
            const key = master ? await deriveWorkspaceKey(master, workspaceID(env)) : undefined
            const stored = key
              ? await encryptBytes(new Uint8Array(bytes), key)
              : new Uint8Array(bytes)
            await env.CHECKPOINTS.put(accountStateKey(seedAgent(env, ONBOARDING_KEY)), stored, {
              httpMetadata: { contentType: "application/gzip" },
              ...(master ? { customMetadata: { encrypted: "1", keyId: await archiveKeyId(master, workspaceID(env)) } } : {}),
            })
            snapshot = true
          }
        }
      } catch {
        // A missing state only means the next conversation reconnects.
      }
    }
    const now = Date.now()
    await settingsDo(env, "/onboarding", {
      completedAt: now,
      ...(snapshot ? { opencodeConnectedAt: now } : {}),
    })
    return Response.json({ ok: true, snapshot })
  }

  return Response.json({ error: "not found" }, { status: 404 })
}

export async function handleGithubCallback(request: Request, env: Env, url: URL): Promise<Response> {
  const back = (status: string) =>
    Response.redirect(`${url.origin}/onboarding/?step=github&status=${status}`, 302)

  const code = url.searchParams.get("code")
  const state = url.searchParams.get("state")
  if (!code || !state) return back("cancelled")
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return back("unconfigured")

  const consumed = (await (await settingsDo(env, "/oauth-state/consume", { state })).json()) as {
    valid?: boolean
  }
  if (!consumed.valid) return back("invalid_state")

  const tokenResponse = await fetch(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
    }),
  })
  const tokenBody = (await tokenResponse.json().catch(() => ({}))) as { access_token?: string }
  if (!tokenBody.access_token) return back("denied")

  let login: string | undefined
  try {
    const user = await fetch(GITHUB_USER_URL, {
      headers: {
        authorization: `Bearer ${tokenBody.access_token}`,
        accept: "application/vnd.github+json",
        "user-agent": "aboiteau",
      },
    })
    if (user.ok) login = ((await user.json()) as { login?: string }).login
  } catch {
    // The token still works for cloning without a display name.
  }

  await settingsDo(env, "/secrets/put", { key: GITHUB_TOKEN_KEY, value: tokenBody.access_token })
  if (login) await settingsDo(env, "/secrets/put", { key: GITHUB_LOGIN_KEY, value: login })
  await settingsDo(env, "/onboarding", {
    githubConnectedAt: Date.now(),
    ...(login ? { githubLogin: login } : {}),
  })
  return back("connected")
}

/** Route shape for span attributes, e.g. `messages` or `debug/messages`. */
function suffixLabel(parts: string[]): string {
  const suffix = parts.slice(3)
  if (suffix.length === 0) return "state"
  return suffix.map((part, index) => (index === 0 ? part : "{value}")).join("/")
}

/** Operator readiness check. Never start a container or return raw binding errors. */
async function healthCheck(env: Env): Promise<Response> {
  const github = Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET)
  const checks: Record<string, { ok: boolean; detail?: string }> = {
    apiToken: { ok: Boolean(env.API_TOKEN) },
    vault: {
      ok: Boolean(env.VAULT_MASTER_KEY) || plaintextArchivesAllowed(env),
      ...(env.VAULT_MASTER_KEY || plaintextArchivesAllowed(env)
        ? {}
        : {
            detail:
              "VAULT_MASTER_KEY is not set; checkpoints and account seeds are disabled (set ALLOW_PLAINTEXT_ARCHIVES=1 to override)",
          }),
    },
    github: github ? { ok: true } : { ok: false, detail: "GitHub OAuth is not configured" },
  }

  try {
    await env.CHECKPOINTS.list({ limit: 1 })
    checks.checkpoints = { ok: true }
  } catch {
    checks.checkpoints = { ok: false, detail: "checkpoint storage unavailable" }
  }

  try {
    const response = await legacySettings(env).fetch("https://settings/get")
    checks.settings = response.ok
      ? { ok: true }
      : { ok: false, detail: `status ${response.status}` }
  } catch {
    checks.settings = { ok: false, detail: "settings unavailable" }
  }

  checks.identity = await identityHealth(env)
  const ok = checks.apiToken.ok && checks.vault.ok && checks.checkpoints.ok && checks.settings.ok && checks.identity.ok
  const trace = traceId()
  return Response.json({ ok, checks, ...(trace ? { traceId: trace } : {}) },
    { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } })
}
