import { accepted, admittedPath, needsBody, advance, effect, wizard, wizardFailure, wizardRoute } from "./blood/wasm-worker-onboarding.js"
import { onboarding as github } from "./blood/api-onboarding.js"
import { conversationEffects, workerDestination, workerReadiness } from "./blood/api-worker-routes"
import { workerRoutesBackend as backend } from "./blood/api-worker-routes"
import { routeConversation, routeFetch } from "./fetch-router"
import { githubCallback } from "./agent-github"
import { boundApiRequest } from "./request-body"
import type { Env } from "./env"
import type { PermissionRequest } from "./conversation"
import { providerChannel, providerIngressError, providerPath } from "./provider-channel/routes"
import { messageRoute, slackIntakeRoute } from "./index-messages"
import { callerContextHeaders } from "./caller-context"
import { credentialConsentSessionHeaders } from "./credential-consent-session"
import { removeConversationIndexes } from "./recent-request-route"
import { extensionOwner } from "./conversation/turn-deadline-extension"
import { type BrowserQuestionAccess } from "./questions"
import { API_APPROVAL_HEADERS } from "./conversation/approval-context"
import { annotate, traceId } from "./telemetry"
import { checkAlerts } from "./alert-scheduling"
import { AlertSourceLimitError, metricsApiRoute } from "./alert-aggregation"
import { applyPlan, previewKind, recover } from "./conversation/request-boundary"
import { MODEL_CATALOG, recommendModel } from "./models"
import { handleSlackIngress } from "./slack-ingress"
import { GITHUB_LOGIN_KEY, GITHUB_TOKEN_KEY, archiveKeyId, legacySettings, seedAgent, workspaceID } from "./vault"
import { encryptBytes } from "./archive-crypto"
import { deriveWorkspaceKey } from "@chester-hill-solutions/vault/core"
import { validateOpencodeKey } from "./opencode-key-validation"
import { logEvent } from "./log"
import { authRoute } from "./auth-routes"
import { authConfigRoute } from "./auth-config"
import { identityHealth } from "./identity-health"
import { workRunTransferRoute } from "./work-run-transfer-route"
import { pinnedStartRefusal } from "./workspace-features"
import { withApiAccess, type ApiAccess } from "./request-middleware"
import { indexBrowserBranch } from "./browser-work-scope"
import { WORKSPACE_BROWSER_CHECK_HEADER } from "./workspace-check-request"
import { enforceRateLimit } from "./rate-limit"
import { encryptionRequired, plaintextArchivesAllowed } from "./archive-policy"
import { parseObjectJson } from "./http-json"
import { handleCheckCollectorRequest } from "./workspace-check-collector"
import {
  alertsRoute, conversationInteractionsRoute, conversationStub, decodePathSegments, safeDecode, settingsDo, turnReadRoute,
} from "./worker-routes"
import { mcpRoute } from "./mcp"
import { branchMcpRoute } from "./branch-mcp"
import { onboardingRoute } from "./onboarding-github-token"
import { webhookIngress, webhookPrefix } from "./automation-webhook-route"
import { AUTOMATION_RUN_LOOKUP_PATH } from "./workspace-automation"
import { GITHUB_REVIEW_DELIVERY_PATH, handleGitHubReviewWebhook } from "./github-review-webhook"
import { TICKET_INTAKE_ADMISSION_PATH } from "./ticket-intake"
import { agentToolRoute, isAgentToolRoute } from "./agent-tool-route"
import { handleTicketWebhook } from "./ticket-intake-webhook"
import { harnessFeedbackRoute } from "./harness-feedback-routes"
import { workspaceConnectPage } from "./workspace-access-ingress"
import { tenancyAdminRoute } from "./tenancy-admin"
import { tenantKeysRoute } from "./api-key-routes"
import { conversationListRoute, usageRoute } from "./api-key-http"
import { accountStateKey } from "./tenancy"
import { limitsApiRoute, operatorLeasesRoute } from "./quota-limits-route"
import { reserveOnboardingSeed } from "./quota-seed"

export { Conversation } from "./conversation"
export { Settings } from "./settings-do"
export { BrokerEgress } from "./provider-channel/broker-egress"
export { GitEgress } from "./git-egress-entrypoint"
export { ProviderEgress } from "./provider-egress-entrypoint"
export { WorkspaceEgress } from "./workspace-egress-entrypoint"

// Tenancy-namespaced keys can exceed 128 chars: `tenant:{64}:agent:{64}:{legacy}`
// where legacy is a Slack `channel:thread` pair (thread_ts has a dot).
// Keep the cap generous but finite. `:` separates segments, `.` appears in thread timestamps.
/** Decode and validate path segments before forwarding them to the container. */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return routeFetch(request, url => workerIngress(request, env, ctx, url), {
      trace: ({ requestID }) => annotate({ "request.id": requestID }),
      propagate: error => error instanceof AlertSourceLimitError,
    })
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(checkAlerts(env))
  },
}

async function workerIngress(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const destination = workerDestination(url.pathname)
  if (destination === "missing") return new Response("not found", { status: 404 })
  if (destination === "collector") return handleCheckCollectorRequest(request, env, url.pathname)
  if (destination === "feedback") return harnessFeedbackRoute(request, env, ctx)
  if (destination === "tickets") return handleTicketWebhook(request, {
    master: env.TICKET_INTAKE_WEBHOOK_KEY,
    repository: env.TICKET_INTAKE_REPOSITORY,
    forward: (intake) => conversationStub(env, ticketIntakeConversation(env)).fetch(`https://conversation${TICKET_INTAKE_ADMISSION_PATH}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(intake),
    }),
  })
  if (destination === "github") return handleGitHubReviewWebhook(request, {
    master: env.GITHUB_REVIEW_WEBHOOK_KEY,
    forward: (key, delivery) => conversationStub(env, key).fetch(`https://conversation${GITHUB_REVIEW_DELIVERY_PATH}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(delivery),
    }),
  })

  // GitHub redirects the browser here without our bearer token; the OAuth
  // state value is the credential, and it is single-use.
  if (destination === "callback") {
    return handleGithubCallback(request, env, url)
  }

  if (destination === "connect") return workspaceConnectPage(request, env, url)
  if (destination === "slack") return handleSlackIngress(request, env, ctx, url)
  const input = await boundApiRequest(request)
  if (input instanceof Response) return providerIngressError(url, input)
  return apiRoute(input, env, url, ctx)
}

/** One configured conversation owns triage; an invalid override falls back rather than 500s. */
function ticketIntakeConversation(env: Env): string {
  return backend.workerRouteStep("ticketConversation", env.TICKET_INTAKE_CONVERSATION)
}

function workspaceOperationPath(url: URL, suffix: string[]): string {
  const path = suffix.join("/")
  if (path === "workspace/automation/run" && url.searchParams.get("lookup") === "1") return AUTOMATION_RUN_LOOKUP_PATH
  return "/" + path + (suffix[1] === "review" ? url.search : "")
}

function isManualAdmission(parts: string[]): boolean {
  return backend.workerRouteStep("manualAdmission", "/" + parts.slice(3).join("/"), Number(parts[1] === "conversations"))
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
  const keys = await tenantKeysRoute(request, env, url)
  if (keys) return keys
  const tenancy = await tenancyAdminRoute(request, env, url)
  if (tenancy) return tenancy
  return withApiAccess(request, env, url, access => handleApi(request, env, url, { ctx, ...access }))
}

/** Public sign-in configuration, then endpoints that apply their own authorization. */
function accountRoute(request: Request, env: Env, url: URL) {
  return authConfigRoute(request, env, url) ?? authRoute(request, env) ??
    githubCallback(request, env, url) ?? workRunTransferRoute(request, env, url.pathname)
}

function isBrowserCheckForward(method: string, suffix: string[], browser: boolean): boolean {
  return browser && method === "POST" && suffix.length === 2 && suffix[0] === "workspace" && suffix[1] === "checks"
}

function workspaceForwardHeaders(method: string, kind: string | undefined, githubCI: boolean, browserCheck = false): Record<string, string> {
  const headers = backend.workerRouteStep("workspaceHeaders", method, Number(kind === "review") + 2 * Number(githubCI))
  if (browserCheck) headers[WORKSPACE_BROWSER_CHECK_HEADER] = "1"
  return headers
}

async function routeScopedApiOperations(request: Request, suffix: string[], conversation: { fetch(input: string, init?: RequestInit): Promise<Response> }, options: { record(): void; extensionOwner(): Promise<string | undefined>; questions?: BrowserQuestionAccess; callerHeaders?: Record<string, string> }): Promise<Response | undefined> {
  const interaction = await conversationInteractionsRoute(request, suffix, conversation, options)
  if (interaction) return interaction
  const plan = backend.workerRouteStep("scoped", "/" + suffix.join("/"), Number(request.method === "POST"))
  if (!plan) return undefined
  if (plan.action === "refuse") return new Response(plan.error, { status: plan.status, headers: { allow: plan.allow } })
  if (plan.action === "replay") return undefined // routeConversation binds the caller.
  if (plan.action === "migrate") return conversation.fetch(plan.url, { method: plan.method })
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
  const refusal = backend.workerRouteStep("revokeBody", typeof parsed.value.turnID, Object.keys(parsed.value).length)
  if (refusal) return Response.json({ error: refusal.error }, { status: refusal.status })
  return conversation.fetch(plan.url, {
    method: plan.method, headers: { "content-type": "application/json" }, body: JSON.stringify(parsed.value),
  })
}

/** `POST .../permissions/:id`: validate one decision and forward it with any denial note. */
async function permissionRoute(
  conversation: { fetch(input: string, init?: RequestInit): Promise<Response> },
  request: Request,
  rawID: string | undefined,
  options: { record: () => void; callerHeaders?: Record<string, string> },
): Promise<Response> {
  const requestID = safeDecode(rawID ?? "")
  const target = backend.workerRouteStep("permissionTarget", "", Number(Boolean(requestID)))
  if ("error" in target) return Response.json({ error: target.error }, { status: target.status })
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
  if ("idempotencyKey" in parsed.value) {
    return Response.json({ error: "idempotencyKey is not supported on the permissions route" }, { status: 400 })
  }
  const body = backend.publicPermission(parsed.value)
  if ("error" in body) return Response.json({ error: body.error }, { status: 400 })
  options.record()
  const res = await conversation.fetch(target.url, {
    method: target.method,
    headers: { ...API_APPROVAL_HEADERS, ...(options.callerHeaders ?? {}) },
    body: JSON.stringify({ requestID: requestID as string, ...body } satisfies PermissionRequest),
  })
  return new Response(res.body, { status: res.status, headers: res.headers })
}

async function limitManualAdmission(env: Env, request: Request, parts: string[], actor: ApiAccess["actor"]): Promise<Response | undefined> {
  if (request.method !== "POST" || !isManualAdmission(parts)) return undefined
  return enforceRateLimit(env.API_RATE_LIMIT, request, "messages", actor)
}

async function browserMessageRoute(input: {
  request: Request
  env: Env
  actor: Parameters<typeof credentialConsentSessionHeaders>[2]
  key: string
  conversation: Parameters<typeof messageRoute>[1]
  recordConversation: Parameters<typeof messageRoute>[2]
  browser: boolean
  creator: () => string | undefined
}): Promise<Response> {
  const consentHeaders = await credentialConsentSessionHeaders(input.env, input.request, input.actor, input.key)
  return messageRoute(input.request, input.conversation, input.recordConversation, {
    browser: input.browser,
    creator: input.creator,
    callerHeaders: callerContextHeaders(input.actor, "http"),
    ...(consentHeaders ? { consentHeaders } : {}),
  })
}

function apiResource(parts: string[], request: Request) {
  const shape = parts.length === 2 ? 2 : Number(parts[2] === "check")
  const plan = backend.workerRouteStep("apiResource", parts[1], shape)
  return plan?.method && plan.method !== request.method ? null : plan
}

function conversationTarget(parts: string[]) {
  const scoped = parts[0] === "api" && parts[1] === "conversations" && Boolean(parts[2])
  const key = scoped ? safeDecode(parts[2] ?? "") ?? "" : ""
  return backend.workerRouteStep("conversationKey", key, Number(scoped)) ?? { key }
}

async function settingsRoute(request: Request, env: Env) {
  const settings = legacySettings(env)
  const target = backend.workerRouteStep("settingsTarget", request.method)
  if ("error" in target) return Response.json({ error: target.error }, { status: target.status })
  if (!target.method) return settings.fetch(target.url)
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
  return settings.fetch(target.url, { method: target.method, body: JSON.stringify(parsed.value) })
}

function globalRoute(request: Request, env: Env, url: URL, { parts, actor }: { parts: string[]; actor: ApiAccess["actor"] }) {
  if (parts[1] === "limits") return limitsApiRoute(request, env, url, actor)
  const resource = apiResource(parts, request)
  switch (resource?.action) {
    case "health": return healthCheck(env)
    case "usage": return usageRoute(env, url, actor)
    case "fetch": return resourceRead(resource.path, env, url, actor)
    case "check": return checkAlerts(env)
    case "models": return Response.json({ models: MODEL_CATALOG, recommended: recommendModel().ref })
    case "settings": return settingsRoute(request, env)
    case "onboarding": return onboardingRoute({ request, env, url, parts, fallback: handleOnboarding })
    default: return alertsRoute(settingsDo.bind(null, env), url, parts, request)
  }
}

function resourceRead(path: string, env: Env, url: URL, actor: ApiAccess["actor"]) {
  if (path === "/metrics") return metricsApiRoute(env, url)
  if (path === "/leases") return operatorLeasesRoute(env)
  if (path === "/conversations") return conversationListRoute(env, actor)
  return undefined
}

interface ConversationRoute {
  request: Request
  env: Env
  url: URL
  key: string
  suffix: string[]
  route: string
  conversation: ReturnType<typeof conversationStub>
  recordConversation(): void
  access: ApiAccess
  effects: ReturnType<typeof conversationEffects>
}

async function handleApi(
  request: Request,
  env: Env,
  url: URL,
  access: ApiAccess & { ctx: ExecutionContext },
): Promise<Response> {
  const { ctx, questions, actor } = access
  const parts = url.pathname.split("/").filter(Boolean) // api, ...

  // Message creation is the cost-driving endpoint; keep it behind the
  // per-principal rate limit before any container work is scheduled.
  const limited = await limitManualAdmission(env, request, parts, actor)
  if (limited) return limited

  const global = globalRoute(request, env, url, { parts, actor })
  if (global) return global

  const target = conversationTarget(parts)
  if ("error" in target) return Response.json({ error: target.error }, { status: target.status })
  const { key } = target
  const suffix = parts.slice(3)
  annotate({ "http.route": "/api/conversations/{key}/{operation}" })
  const recordConversation = () =>
    ctx.waitUntil(settingsDo(env, "/conversations", { key }).catch(() => undefined))

  const effects = conversationEffects(suffix)
  if (effects.intake) return slackIntakeRoute(request, env, key)
  const conversation = conversationStub(env, key)
  const scopedOperation = await routeScopedApiOperations(request, suffix, conversation, {
    record: recordConversation, questions, extensionOwner: () => extensionOwner(request, env, key),
    callerHeaders: callerContextHeaders(actor, "http"),
  })
  if (scopedOperation) return scopedOperation
  const route = "/" + suffix.join("/")
  const input = { request, env, url, key, suffix, route, conversation, recordConversation, access, effects }
  return workspaceRoute(input) ?? conversationRoute(input)
}

function workspaceRoute(input: ConversationRoute) {
  const { request, url, conversation, route, effects } = input
  const methodCode = ["", "GET", "PUT", "POST"].indexOf(request.method)
  const proxy = backend.workerRouteStep("workspaceProxy", route, methodCode)
  if (proxy) {
    if ("error" in proxy) return new Response(proxy.error, { status: proxy.status, headers: { allow: proxy.allow } })
    return conversation.fetch(proxy.url + url.search, { method: request.method,
      ...(proxy.body ? { headers: { "content-type": "application/json" }, body: request.body } : {}) })
  }

  if (effects.workspace) return forwardWorkspace(input, effects.workspace.recordOnSuccess)
  const operation = backend.workerRouteStep("operatorRoute", route, methodCode)
  if (operation) return operatorRoute(input, operation)
  return undefined
}

async function forwardWorkspace(input: ConversationRoute, recordOnSuccess?: string) {
  const { conversation, request, url, suffix, recordConversation, access: { githubCI, browser } } = input
  // The DO applies operation-specific schemas and tighter payload limits.
  const response = await conversation.fetch(`https://conversation${workspaceOperationPath(url, suffix)}`, {
    method: request.method, headers: workspaceForwardHeaders(request.method, suffix[1], githubCI, isBrowserCheckForward(request.method, suffix, browser)), body: request.body,
  })
  if (recordOnSuccess && request.method === recordOnSuccess && response.ok) recordConversation()
  return response
}

type OperatorRoute = NonNullable<ReturnType<typeof backend.workerRouteStep<"operatorRoute">>>

async function operatorRoute(input: ConversationRoute, operation: OperatorRoute) {
  const { request, url, conversation, key, env, access: { browser } } = input
  if (operation.action === "refuse") {
    return Response.json({ error: operation.error }, {
      status: operation.status, ...(operation.allow ? { headers: { allow: operation.allow } } : {}),
    })
  }
  if (operation.action === "read") return conversation.fetch(operation.url)
  if (operation.action === "preview") return previewKind(url, kind => conversation.fetch(`${operation.url}?kind=${kind}`))
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
  if (operation.action === "index") {
    const refusal = pinnedStartRefusal(parsed.value, { env, key })
    if (refusal) return refusal
    return indexBrowserBranch(env, key, browser, await conversation.fetch(operation.url, {
      method: operation.method, headers: { "content-type": "application/json" }, body: JSON.stringify(parsed.value),
    }))
  }
  return operatorWrite(input, operation, parsed.value)
}

function operatorWrite(
  { conversation, recordConversation }: ConversationRoute,
  operation: Extract<OperatorRoute, { record: boolean }>,
  value: Record<string, unknown>,
) {
  const forward = async (body: unknown) => {
    const response = await conversation.fetch(operation.url, {
      method: operation.method,
      ...(operation.json ? { headers: { "content-type": "application/json" } } : {}),
      body: JSON.stringify(body),
    })
    if (operation.record && response.ok) recordConversation()
    return new Response(response.body, { status: response.status, headers: response.headers })
  }
  if (operation.action === "recover") return recover(value, (action, expectedSnapshotID) => forward({ action, expectedSnapshotID }))
  if (operation.action === "reconcile") return forward(value)
  return applyPlan(operation.action, value, ({ expectedPlanID }) => forward({ expectedPlanID }))
}

function conversationRoute(input: ConversationRoute) {
  const { request, env, key, suffix, conversation, recordConversation, access: { actor, browser, creatorFor } } = input
  const routed = routeConversation(request, suffix, {
    submit: () => browserMessageRoute({ request, env, actor, key, conversation, recordConversation, browser, creator: () => creatorFor?.(key) }),
    replay: () => messageRoute(request, conversation, undefined, { replayOnly: true, browser, callerHeaders: callerContextHeaders(actor, "http") }),
    events(headers) {
      recordConversation()
      return conversation.fetch("https://conversation/events", { headers })
    },
    turns: path => turnReadRoute(conversation, path, recordConversation),
  })
  if (routed) return routed

  return inspectConversation(input) ?? changeConversation(input)
}

function inspectConversation({ request, route, conversation, recordConversation, url }: ConversationRoute) {
  if (request.method === "GET") {
    const read = backend.workerRouteStep("readRoute", route)
    if (read) {
      if (read.record) recordConversation()
      return conversation.fetch(read.url)
    }
  }
  if (request.method === "POST") {
    const write = backend.workerRouteStep("writeRoute", route)
    if (write) {
      recordConversation()
      return conversation.fetch(write.url + (write.query ? url.search : ""), { method: write.method })
    }
  }
  return undefined
}

async function changeConversation(input: ConversationRoute) {
  const { request, env, key, suffix, conversation, recordConversation, effects, access: { actor } } = input
  const deletion = effects.deletion(request.method)
  if (deletion) {
    recordConversation()
    const res = await conversation.fetch(deletion.url, { method: deletion.method })
    if (res.ok) return removeConversationIndexes(env, key, res)
    return res
  }

  if (effects.permission(request.method)) return permissionRoute(conversation, request, suffix[1], { record: recordConversation, callerHeaders: callerContextHeaders(actor, "http") })

  const { missing } = effects
  return Response.json({ error: missing.error }, { status: missing.status })
}

// ------------------------------------------------------------------ onboarding

function githubConfigured(env: Env) {
  return Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET)
}

async function wizardStatus(env: Env, step: number) {
  const settings = (await (await settingsDo(env, effect(wizard.settings, step))).json()) as {
    onboarding?: Record<string, unknown>
    workspaceRepo?: string
    workspaceBranch?: string
    model?: string
  }
  step = advance(step, true)
  const secrets = (await (await settingsDo(env, effect(wizard.settings, step))).json().catch(() => ({}))) as {
    keys?: string[]
  }
  const keys = secrets.keys ?? []
  return Response.json({
    configured: {
      github: githubConfigured(env),
      vault: Boolean(env.VAULT_MASTER_KEY),
    },
    onboarding: settings.onboarding ?? {},
    workspace: {
      repo: settings.workspaceRepo ?? "",
      branch: settings.workspaceBranch ?? wizard.branch,
    },
    model: settings.model ?? "",
    secrets: {
      github: keys.includes(GITHUB_TOKEN_KEY),
    },
  })
}

async function wizardProxy(request: Request, env: Env, parts: string[]) {
  const path = decodePathSegments(parts.slice(3))
  if (!admittedPath(path, request)) return wizardFailure(0)
  if (advance(11, request.method === "POST" && path.startsWith(wizard.integration)) === 12) {
    const parsed = await parseObjectJson(request.clone())
    if (!accepted(12, parsed)) return Response.json({ error: parsed.error }, { status: wizard.parseStatus })
    if (advance(13, path === wizard.validate) === 15) {
      const validation = await validateOpencodeKey(parsed.value.key)
      if (!accepted(15, validation)) return Response.json({ error: validation.error, code: validation.code }, { status: validation.status })
    }
  }
  const conversation = conversationStub(env, wizard.key)
  const body = needsBody(request) ? await request.text() : undefined
  const res = await conversation.fetch(`${wizard.proxy}${path}`, {
    method: request.method,
    ...(body === undefined ? {} : { body }),
  })
  const headers = new Headers(res.headers)
  for (const name of wizard.strip) headers.delete(name)
  return new Response(res.body, { status: res.status, headers })
}

async function storeOnboardingSnapshot(env: Env, bytes: Uint8Array<ArrayBuffer>): Promise<{ snapshot: boolean; response?: Response }> {
  const master = env.VAULT_MASTER_KEY
  const key = master ? await deriveWorkspaceKey(master, workspaceID(env)) : undefined
  const stored = key ? await encryptBytes(bytes, key) : bytes
  const seedKey = accountStateKey(seedAgent(env, wizard.key))
  const reservation = await reserveOnboardingSeed(env, seedKey, stored.byteLength)
  if (reservation.response) return { snapshot: false, response: reservation.response }
  try {
    await env.CHECKPOINTS.put(seedKey, stored, {
      httpMetadata: { contentType: "application/gzip" },
      ...(master ? { customMetadata: { encrypted: "1", keyId: await archiveKeyId(master, workspaceID(env)) } } : {}),
    })
  } catch (error) { await reservation.revert?.(); throw error }
  return { snapshot: true }
}

async function wizardSnapshot(env: Env): Promise<{ snapshot: boolean; response?: Response }> {
  if (advance(45, encryptionRequired(env)) === 48) {
    logEvent(wizard.skip, { reason: wizard.reason })
    return { snapshot: false }
  }
  try {
    const conversation = conversationStub(env, wizard.key)
    const res = await conversation.fetch(wizard.checkpoint)
    if (advance(49, res.ok) === 51) return { snapshot: false }
    const bytes = await res.arrayBuffer()
    if (advance(50, bytes.byteLength > 0) === 51) return { snapshot: false }
    return await storeOnboardingSnapshot(env, new Uint8Array(bytes))
  } catch {
    // A missing state only means the next conversation reconnects.
    return { snapshot: false }
  }
}

async function finishWizard(env: Env) {
  const current = await (await settingsDo(env, effect(wizard.settings, 42))).json<{ onboarding?: { opencodeConnectedAt?: number } }>()
  if (advance(42, Boolean(current.onboarding?.opencodeConnectedAt)) === 43) {
    const status = await conversationStub(env, wizard.key).fetch(wizard.probe)
    const step = advance(43, status.ok)
    if (step !== 44) return wizardFailure(step)
    const body = await status.json<{ connected?: boolean }>()
    const next = advance(step, body.connected === true)
    if (next !== 45) return wizardFailure(next)
  }
  const { snapshot, response } = await wizardSnapshot(env)
  if (response) return response
  const now = Date.now()
  await settingsDo(env, wizard.update, {
    completedAt: now,
    ...(advance(51, snapshot) === 53 ? { opencodeConnectedAt: now } : {}),
  })
  return Response.json({ ok: true, snapshot })
}

export async function handleOnboarding(
  request: Request,
  env: Env,
  url: URL,
  parts: string[],
): Promise<Response> {
  let step = wizardRoute(parts, request)
  if (step === 2) return wizardStatus(env, step)
  if (step === 10) return wizardProxy(request, env, parts)
  if (step === 21) {
    const res = await conversationStub(env, wizard.key).fetch(wizard.reset, { method: "POST" })
    return new Response(res.body, { status: res.status, headers: res.headers })
  }
  if (step === 34) step = advance(step, githubConfigured(env))
  if (step === 35) {
    const state = crypto.randomUUID().replace(/-/g, "")
    await settingsDo(env, effect(wizard.settings, step), { state })
    const redirect = `${url.origin}${wizard.callback}`
    const authorize = new URL(effect(wizard.authorization, advance(step, true)))
    authorize.searchParams.set("client_id", env.GITHUB_CLIENT_ID as string)
    authorize.searchParams.set("redirect_uri", redirect)
    authorize.searchParams.set("scope", wizard.scope)
    authorize.searchParams.set("state", state)
    return Response.json({ url: authorize.toString(), redirect })
  }
  if (step === 37) {
    await settingsDo(env, effect(wizard.settings, step), { key: GITHUB_TOKEN_KEY })
    step = advance(step, true)
    await settingsDo(env, effect(wizard.settings, step), { key: GITHUB_LOGIN_KEY })
    await settingsDo(env, effect(wizard.settings, advance(step, true)), { githubConnectedAt: undefined, githubLogin: undefined })
    return Response.json({ ok: true })
  }
  if (step === 42) return finishWizard(env)
  return wizardFailure(step)
}

export async function handleGithubCallback(request: Request, env: Env, url: URL): Promise<Response> {
  const back = (step: number) =>
    Response.redirect(`${url.origin}${wizard.back}${effect(wizard.statuses, step)}`, wizard.redirect)

  const code = url.searchParams.get("code")
  const state = url.searchParams.get("state")
  let step = advance(60, Boolean(code && state))
  if (step === 61) step = advance(step, githubConfigured(env))
  if (step !== 62) return back(step)
  const consumed = await (await settingsDo(env, wizard.consume, { state })).json<{ valid?: boolean }>()
  step = advance(step, Boolean(consumed.valid))
  if (step !== 63) return back(step)

  const tokenResponse = await fetch(wizard.exchange, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
    }),
  })
  const tokenBody = (await tokenResponse.json().catch(() => ({}))) as { access_token?: string }
  step = advance(step, Boolean(tokenBody.access_token))
  if (step !== 64) return back(step)
  let login: string | undefined
  try {
    const user = await fetch(github.url, {
      headers: {
        authorization: `Bearer ${tokenBody.access_token}`,
        accept: github.accept,
        "user-agent": github.agent,
      },
    })
    if (advance(step, user.ok) === 65) login = ((await user.json()) as { login?: string }).login
  } catch {
    // The token still works for cloning without a display name.
  }

  await settingsDo(env, wizard.put, { key: GITHUB_TOKEN_KEY, value: tokenBody.access_token })
  step = advance(66, Boolean(login))
  if (step === 67) {
    await settingsDo(env, wizard.put, { key: GITHUB_LOGIN_KEY, value: login })
    step = advance(step, true)
  }
  await settingsDo(env, wizard.update, {
    githubConnectedAt: Date.now(),
    ...(step === 69 ? { githubLogin: login } : {}),
  })
  return back(advance(step, true))
}

function vaultAvailable(env: Env) {
  return Boolean(env.VAULT_MASTER_KEY) || plaintextArchivesAllowed(env)
}

/** Operator readiness check. Never start a container or return raw binding errors. */
async function healthCheck(env: Env): Promise<Response> {
  const github = Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET)
  const apiToken = Boolean(env.OPERATOR_TOKEN)
  // Keep both observations: bindings can change between the check and its detail.
  const vault = vaultAvailable(env)
  const vaultDetailAvailable = vaultAvailable(env)
  let checkpoints, settings, settingsStatus
  try {
    await env.CHECKPOINTS.list({ limit: 1 })
    checkpoints = true
  } catch {
    checkpoints = false
  }
  try {
    const response = await legacySettings(env).fetch("https://settings/get")
    settings = Boolean(response.ok)
    if (!settings) settingsStatus = `${response.status}`
  } catch {
    settings = false
  }
  const { ok, checks: { apiToken: operatorToken, ...rest }, status, headers } = workerReadiness({
    apiToken, vault, vaultDetailAvailable, github, checkpoints, settings, settingsStatus, identity: await identityHealth(env),
  })
  const checks = { operatorToken, ...rest }
  const trace = traceId()
  return Response.json({ ok, checks, ...(trace ? { traceId: trace } : {}) }, { status, headers })
}
