import { accepted, admittedPath, needsBody, advance, effect, wizard, wizardFailure, wizardRoute } from "./blood/wasm-worker-onboarding.js"
import { onboarding as github } from "./blood/api-onboarding.js"
import { boundApiRequest } from "./request-body"
import type { Env } from "./env"
import type { PermissionRequest } from "./conversation"
import { providerChannel, providerIngressError } from "./provider-channel/routes"
import { messageRoute, slackIntakeRoute } from "./index-messages"
import { workerDestination } from "./blood/api-worker-routes"
import { backend } from "./blood/backend"
import { annotate, traceId } from "./telemetry"
import { checkAlerts } from "./alert-scheduling"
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
import {
  alertsRoute, conversationInteractionsRoute, conversationStub, decodePathSegments, isConversationInteractionRequest, safeDecode, settingsDo, turnReadRoute,
} from "./worker-routes"
import { mcpRoute } from "./mcp"
import { branchMcpRoute } from "./branch-mcp"
import { onboardingRoute } from "./onboarding-github-token"
import { webhookIngress } from "./automation-webhook-route"
import { GITHUB_REVIEW_DELIVERY_PATH, handleGitHubReviewWebhook } from "./github-review-webhook"
import { TICKET_INTAKE_ADMISSION_PATH } from "./ticket-intake"
import { agentToolRoute, isAgentToolRoute } from "./agent-tool-route"
import { handleTicketWebhook } from "./ticket-intake-webhook"
import { harnessFeedbackRoute } from "./harness-feedback-routes"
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
    const destination = workerDestination(url.pathname)
    if (destination === "health") return new Response("ok")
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
    return apiRoute(input, env, url, { ctx, destination })
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(checkAlerts(env))
  },
}

/** One configured conversation owns triage; an invalid override falls back rather than 500s. */
function ticketIntakeConversation(env: Env): string {
  return backend.workerRouteStep("ticketConversation", env.TICKET_INTAKE_CONVERSATION)
}

function isManualAdmission(parts: string[]): boolean {
  return backend.workerRouteStep("manualAdmission", "/" + parts.slice(3).join("/"), Number(parts[1] === "conversations"))
}

function isProjectSetupOperatorPath(url: URL): boolean {
  const parts = url.pathname.split("/").filter(Boolean)
  const scoped = parts[0] === "api" && parts[1] === "conversations"
  return backend.workerRouteStep("operatorPath", "/" + parts.slice(3).join("/"), Number(scoped))
}

async function apiRoute(request: Request, env: Env, url: URL, { ctx, destination }: { ctx: ExecutionContext; destination: ReturnType<typeof workerDestination> }): Promise<Response> {
  if (destination === "provider") return providerChannel(request, env, url)
  if (destination === "api" && isAgentToolRoute(url.pathname)) return agentToolRoute(request, env)
  if (destination === "automation") return webhookIngress(request, env, url)
  if (destination === "branches") return branchMcpRoute(request, env, ctx)
  const account = accountRoute(request, env, url)
  if (account) return account
  const mcp = destination === "mcp" ? await mcpRoute(request, env, ctx) : undefined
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
  if (isProjectSetupOperatorPath(url)) {
    const denied = backend.workerRouteStep("setupAuthority", "", Number(auth.actor.kind === "bearer" && auth.actor.token === "api"))
    if (denied) return Response.json({ error: denied.error }, { status: denied.status })
  }
  if (auth.actor.kind === "bearer" && auth.actor.token === "mcp") {
    const denied = backend.workerRouteStep("interactionAuthority", "", Number(restrictedInteraction(request, url)))
    if (denied) return Response.json({ error: denied.error }, { status: denied.status })
  }
  const response = url.pathname === "/api/session" && request.method === "GET"
    ? await browserSessionContext(env, auth.actor)
    : await handleScopedApi(request, env, url, { ctx, actor: auth.actor })
  return withSessionCookies(response, auth.actor)
}

function restrictedInteraction(request: Request, url: URL) {
  return isConversationInteractionRequest(request, url) ||
    (request.method === "DELETE" && backend.workerRouteStep("restrictedDelete", "/" + url.pathname.split("/").filter(Boolean).slice(3).join("/")))
}

async function handleScopedApi(request: Request, env: Env, url: URL, { ctx, actor }: { ctx: ExecutionContext; actor: AuthActor }): Promise<Response> {
  if (url.pathname === "/api/session/agent") return selectBrowserAgent(request, env, actor)
  const scoped = await browserWorkBoundary(request, env, url, actor)
  return scoped ?? handleApi(request, env, url, { ctx, githubCI: workReviewAuthority(actor), browser: actor.kind === "session" })
}

function workReviewAuthority(actor: AuthActor): boolean {
  const kind = actor.kind
  return backend.workerRouteStep("reviewAuthority", kind, Number(kind === "bearer" && actor.token === "api"))
}

function workspaceForwardHeaders(method: string, kind: string | undefined, githubCI: boolean): Record<string, string> {
  return backend.workerRouteStep("workspaceHeaders", method, Number(kind === "review") + 2 * Number(githubCI))
}

async function routeScopedApiOperations(request: Request, suffix: string[], conversation: { fetch(input: string, init?: RequestInit): Promise<Response> }, options: { record(): void; browser: boolean }): Promise<Response | undefined> {
  const interaction = await conversationInteractionsRoute(request, suffix, conversation, options.record)
  if (interaction) return interaction
  const plan = backend.workerRouteStep("scoped", "/" + suffix.join("/"), Number(request.method === "POST"))
  if (!plan) return undefined
  if (plan.action === "refuse") return new Response(plan.error, { status: plan.status, headers: { allow: plan.allow } })
  if (plan.action === "replay") return messageRoute(request, conversation, undefined, { replayOnly: true, browser: options.browser })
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
  record: () => void,
): Promise<Response> {
  const requestID = safeDecode(rawID ?? "")
  const target = backend.workerRouteStep("permissionTarget", "", Number(Boolean(requestID)))
  if ("error" in target) return Response.json({ error: target.error }, { status: target.status })
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
  const body = backend.publicPermission(parsed.value)
  if ("error" in body) return Response.json({ error: body.error }, { status: 400 })
  record()
  const res = await conversation.fetch(target.url, {
    method: target.method,
    body: JSON.stringify({ requestID: requestID as string, ...body } satisfies PermissionRequest),
  })
  return new Response(res.body, { status: res.status, headers: res.headers })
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

async function handleApi(
  request: Request,
  env: Env,
  url: URL,
  { ctx, githubCI, browser }: { ctx: ExecutionContext; githubCI: boolean; browser: boolean },
): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean) // api, ...

  // Message creation is the cost-driving endpoint; keep it behind the
  // per-client rate limit before any container work is scheduled.
  if (request.method === "POST" && isManualAdmission(parts)) {
    const limited = await enforceRateLimit(env.API_RATE_LIMIT, request, "messages")
    if (limited) return limited
  }

  const resource = apiResource(parts, request)
  if (resource?.action === "health") return healthCheck(env)
  if (resource?.action === "usage") {
    const [today, settings] = await Promise.all([
      settingsDo(env, "/usage/today"),
      settingsDo(env, "/get"),
    ])
    const usage = (await today.json()) as Record<string, unknown>
    const current = (await settings.json()) as { dailyBudgetUSD?: number }
    return Response.json({ ...usage, budgetUSD: current.dailyBudgetUSD ?? 0 })
  }

  if (resource?.action === "fetch") return settingsDo(env, resource.path + (resource.query ? url.search : ""))
  if (resource?.action === "check") return checkAlerts(env)

  const alerts = alertsRoute(settingsDo.bind(null, env), url, parts, request)
  if (alerts) return alerts

  if (resource?.action === "models") {
    return Response.json({ models: MODEL_CATALOG, recommended: recommendModel().ref })
  }

  if (resource?.action === "settings") {
    const settings = legacySettings(env)
    const target = backend.workerRouteStep("settingsTarget", request.method)
    if ("error" in target) return Response.json({ error: target.error }, { status: target.status })
    if (!target.method) return settings.fetch(target.url)
    const parsed = await parseObjectJson(request)
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
    return settings.fetch(target.url, { method: target.method, body: JSON.stringify(parsed.value) })
  }
  if (resource?.action === "onboarding") return onboardingRoute({ request, env, url, parts, fallback: handleOnboarding })

  const target = conversationTarget(parts)
  if ("error" in target) return Response.json({ error: target.error }, { status: target.status })
  const { key } = target
  annotate({ "conversation.key": key, "http.route": `/api/conversations/{key}/${suffixLabel(parts)}` })
  const recordConversation = () =>
    ctx.waitUntil(settingsDo(env, "/conversations", { key }).catch(() => undefined))

  const suffix = parts.slice(3)
  if (suffix.length === 1 && suffix[0] === "slack-intake") return slackIntakeRoute(request, env, key)
  const conversation = conversationStub(env, key)
  const scopedOperation = await routeScopedApiOperations(request, suffix, conversation, { record: recordConversation, browser })
  if (scopedOperation) return scopedOperation
  const route = "/" + suffix.join("/")
  const methodCode = ["", "GET", "PUT", "POST"].indexOf(request.method)
  const proxy = backend.workerRouteStep("workspaceProxy", route, methodCode)
  if (proxy) {
    if ("error" in proxy) return new Response(proxy.error, { status: proxy.status, headers: { allow: proxy.allow } })
    return conversation.fetch(proxy.url + url.search, { method: request.method,
      ...(proxy.body ? { headers: { "content-type": "application/json" }, body: request.body } : {}) })
  }

  if (suffix[0] === "workspace" && ["automation", "checks", "publish", "review", "sync"].includes(String(suffix[1]))) {
    // The DO applies operation-specific schemas and tighter payload limits.
    const response = await conversation.fetch(`https://conversation/${suffix.join("/")}${suffix[1] === "review" ? url.search : ""}`, {
      method: request.method, headers: workspaceForwardHeaders(request.method, suffix[1], githubCI), body: request.body,
    })
    if (suffix[1] === "automation" && request.method === "PUT" && response.ok) recordConversation()
    return response
  }

  const operation = backend.workerRouteStep("operatorRoute", route, methodCode)
  if (operation) {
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
      return indexBrowserBranch(env, key, browser, await conversation.fetch(operation.url, {
        method: operation.method, headers: { "content-type": "application/json" }, body: JSON.stringify(parsed.value),
      }))
    }
    const forward = async (body: unknown) => {
      const response = await conversation.fetch(operation.url, {
        method: operation.method,
        ...(operation.json ? { headers: { "content-type": "application/json" } } : {}),
        body: JSON.stringify(body),
      })
      if (operation.record && response.ok) recordConversation()
      return new Response(response.body, { status: response.status, headers: response.headers })
    }
    if (operation.action === "recover") return recover(parsed.value, (action, expectedSnapshotID) => forward({ action, expectedSnapshotID }))
    if (operation.action === "reconcile") return forward(parsed.value)
    return applyPlan(operation.action, parsed.value, ({ expectedPlanID }) => forward({ expectedPlanID }))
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

  if (request.method === "DELETE" && suffix.length === 0) {
    recordConversation()
    const res = await conversation.fetch("https://conversation/delete", { method: "DELETE" })
    if (res.ok) await settingsDo(env, "/conversations/delete", { key }).catch(() => undefined)
    return res
  }

  if (request.method === "POST" && suffix.length === 2 && suffix[0] === "permissions") {
    return permissionRoute(conversation, request, suffix[1], recordConversation)
  }

  return Response.json({ error: "not found" }, { status: 404 })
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

async function wizardSnapshot(env: Env) {
  if (advance(45, encryptionRequired(env)) === 48) {
    logEvent(wizard.skip, { reason: wizard.reason })
    return false
  }
  try {
    const conversation = conversationStub(env, wizard.key)
    const res = await conversation.fetch(wizard.checkpoint)
    if (advance(49, res.ok) === 51) return false
    const bytes = await res.arrayBuffer()
    if (advance(50, bytes.byteLength > 0) === 51) return false
    const master = env.VAULT_MASTER_KEY
    const key = master ? await deriveWorkspaceKey(master, workspaceID(env)) : undefined
    const stored = key
      ? await encryptBytes(new Uint8Array(bytes), key)
      : new Uint8Array(bytes)
    await env.CHECKPOINTS.put(accountStateKey(seedAgent(env, wizard.key)), stored, {
      httpMetadata: { contentType: "application/gzip" },
      ...(master ? { customMetadata: { encrypted: "1", keyId: await archiveKeyId(master, workspaceID(env)) } } : {}),
    })
    return true
  } catch {
    // A missing state only means the next conversation reconnects.
    return false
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
  const snapshot = await wizardSnapshot(env)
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

/** Route shape for span attributes, e.g. `messages` or `debug/messages`. */
function suffixLabel(parts: string[]): string {
  const suffix = parts.slice(3)
  if (suffix.length === 0) return "state"
  return suffix.map((part, index) => (index === 0 ? part : "{value}")).join("/")
}

const healthPolicy = backend.workerRouteStep("health")

function vaultAvailable(env: Env) {
  return Boolean(env.VAULT_MASTER_KEY) || plaintextArchivesAllowed(env)
}

/** Operator readiness check. Never start a container or return raw binding errors. */
async function healthCheck(env: Env): Promise<Response> {
  const policy = healthPolicy
  const github = Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET)
  const apiToken = { ok: Boolean(env.API_TOKEN) }
  // Keep both observations: bindings can change between the check and its detail.
  const vault = {
    ok: vaultAvailable(env),
    ...(vaultAvailable(env) ? {} : { detail: policy.vault }),
  }
  let checkpoints, settings
  try {
    await env.CHECKPOINTS.list({ limit: 1 })
    checkpoints = { ok: true }
  } catch {
    checkpoints = { ok: false, detail: policy.checkpoints }
  }
  try {
    const response = await legacySettings(env).fetch("https://settings/get")
    settings = response.ok ? { ok: true } : { ok: false, detail: policy.statusPrefix + `${response.status}` }
  } catch {
    settings = { ok: false, detail: policy.settings }
  }
  const checks = {
    apiToken, vault, github: github ? { ok: true } : { ok: false, detail: policy.github },
    checkpoints, settings, identity: await identityHealth(env),
  }
  const ok = policy.required.every(name => checks[name].ok)
  const trace = traceId()
  return Response.json({ ok, checks, ...(trace ? { traceId: trace } : {}) },
    { status: ok ? policy.ready : policy.unavailable, headers: policy.headers })
}
