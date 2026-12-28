import { callOut, wasm, writePair } from "./runtime.js"

type Failure = { status: 400 | 401 | 503; error: string }
type Read = { effect: "fetch" | "recordFetch"; url: string }
type Bounded = "provider" | "agent" | "automation" | "api" | "branches" | "mcp"
type Interaction = { effect: "recordForward"; url: string }

type Destination = "health" | "collector" | "feedback" | "tickets" | "github" | "callback" |
  "provider" | "automation" | "api" | "branches" | "mcp" | "connect" | "slack" | "missing"
type Probe = Exclude<Bounded, "api"> | "config" | "auth" | "transfer" | "tenancy"
type Authority = "api" | "mcp" | "session"
type Access = {
  agentPaths: string[]
  beforeAuth: Record<Bounded, Probe[]>
  actors: Record<Authority, { githubCI: boolean; browser: boolean; gates: ("setup" | "restricted")[] }>
  conversation: string
  setup: { suffix: string; status: 403; error: string }
  restricted: { method: string; suffix: string; status: 401; error: string }
  session: { path: string; method: string }
  select: string
  interactions: { method: string; kind: string; length: number; action?: string; url: string }[]
}
type DispatchTable = {
  exact: Record<string, Destination>
  prefixes: Record<string, Destination>
  fallback: Destination
}

type MethodRefusal = { status: 405; error: string; allow: string }
interface WorkerSteps {
  health: {
    required: ("apiToken" | "vault" | "checkpoints" | "settings" | "identity")[]
    github: string; vault: string; checkpoints: string; settings: string; statusPrefix: string
    ready: 200; unavailable: 503; headers: { "cache-control": "no-store" }
  }
  readiness: {
    ok: boolean; status: 200 | 503
    vault: "vault" | null; github: "github" | null; checkpoints: "checkpoints" | null
    settings: "settings" | "statusPrefix" | null
  }
  suffixLabel: { empty: string; keep: 1; redacted: string }
  access: Access
  setupAuthority: { status: 403; error: string } | null
  interactionAuthority: { status: 401; error: string } | null
  restrictedDelete: boolean
  apiResource: ({ action: "health" | "usage" | "models" | "check" | "settings" | "onboarding" } |
    { action: "fetch"; path: string; query: boolean }) & { method?: "GET" | "POST" } | null
  settingsTarget: { url: string; method?: "POST" } | { status: 404; error: string }
  conversationKey: { status: 400 | 404; error: string } | null
  operatorRoute: { action: "refuse"; status: 405; error: string; allow?: string } |
    { action: "read"; url: string } | { action: "preview"; url: string } |
    { action: "index"; method: "PUT"; url: string } |
    { action: "recover" | "cutover" | "upgrade" | "reconcile"; method: "POST"; url: string; record: boolean; json: boolean } | null
  planID: boolean
  previewKind: boolean
  scoped: ({ action: "refuse" } & MethodRefusal) | { action: "replay" } |
    { action: "revoke" | "migrate"; method: "POST"; url: string } | null
  revokeBody: Failure | null
  forwarding: {
    intake: Segment
    workspace: string
    operations: Record<string, { query: boolean; recordOnSuccess?: string }>
    message: Segment & { method: string }
    events: Segment & { method: string; url: string; accept: string; cursor: string }
    deletion: { method: string; length: number; url: string; cleanup: string }
    permission: Segment & { method: string }
    missing: { error: string; status: 404 }
  }
  readRoute: { record: boolean; url: string } | null
  writeRoute: { method: "POST"; query: boolean; url: string } | null
  workspaceProxy: MethodRefusal | { url: string; body: boolean } | null
  dispatch: DispatchTable
  manualAdmission: boolean
  operatorPath: boolean
  reviewAuthority: boolean
  ticketConversation: string
  workspaceHeaders: Record<string, string>
  authProvider: "email" | "slack" | null
  permission: "decision" | "note" | { error: string }
  permissionTarget: Failure | { url: string; method: "POST" }
  settings: { method: "explicit" | "GET" | "POST"; body: boolean }
  token: Failure | "verify"
  verified: Failure | null
  alerts: "method" | null
  alertRead: { path: string } | "method"
  alertClear: { path: string; method: "DELETE" } | null
  turn: "length" | null
  turnLength: Read | "replyLength"
  replyLength: "turnAction" | null
  turnTarget: "detail" | "reply" | null
  turnAction: "reply" | null
  detail: Read | Failure
  reply: Read | Failure
  prefix: boolean
  interaction: "length" | "decode" | null
  questionLength: "kind" | null
  questionList: Interaction | null
  post: "questionSize" | "cancelSize" | null
  questionSize: "answer" | null
  cancelSize: "action" | null
  cancelAction: "cancel" | null
  answer: Interaction | null
  cancel: Interaction | null
  forward: "fetch" | { effect: "textFetch"; method: "POST"; headers: { "content-type": string } }
  segment: boolean
}

export const workerRoutesBackend = {
  publicPermission(body: Record<string, unknown>) {
    const { decision, message } = body
    const length = message === undefined ? 0 : typeof message === "string" ? message.length : -1
    const plan = workerRoutesBackend.workerRouteStep("permission", typeof decision === "string" ? decision : "", length)
    if (typeof plan === "object") return plan
    const accepted = decision as "once" | "always" | "reject"
    return plan === "note" ? { decision: accepted, message: message as string } : { decision: accepted }
  },

  workerRouteStep<K extends keyof WorkerSteps>(operation: K, value = "", count = 0): WorkerSteps[K] {
    const { firstPointer, firstLength, secondPointer, secondLength } = writePair(operation, value)
    return JSON.parse(callOut((out, size) =>
      wasm.worker_route_step(firstPointer, firstLength, secondPointer, secondLength, count, out, size)))
  },
}

// Apply the span policy locally: no suffix segment enters the label ABI.
const label = workerRoutesBackend.workerRouteStep("suffixLabel")
export function suffixLabel(suffix: string[]) {
  if (!suffix.length) return label.empty
  return suffix.slice(0, label.keep).join("/") + label.redacted.repeat(suffix.length - label.keep)
}

const health = workerRoutesBackend.workerRouteStep("health")
// Only these eight flags affect the plan. Status text and identity stay request-local.
const readinessPlans: WorkerSteps["readiness"][] = []
type Observations = {
  apiToken: boolean; vault: boolean; vaultDetailAvailable: boolean; github: boolean
  checkpoints: boolean; settings: boolean; settingsStatus?: string; identity: { ok: boolean; detail?: string }
}

export function workerReadiness(input: Observations) {
  const { apiToken, vault, vaultDetailAvailable, github, checkpoints, settings, settingsStatus, identity } = input
  const flags = Number(apiToken) | Number(vault) << 1 | Number(checkpoints) << 2 | Number(settings) << 3 |
    Number(identity.ok) << 4 | Number(vaultDetailAvailable) << 5 | Number(github) << 6 | Number(settingsStatus !== undefined) << 7
  const plan = readinessPlans[flags] ??= workerRoutesBackend.workerRouteStep("readiness", "", flags)
  const check = (ok: boolean, detail: "vault" | "github" | "checkpoints" | "settings" | "statusPrefix" | null) =>
    detail === null ? { ok } : { ok, detail: health[detail] + (detail === "statusPrefix" ? settingsStatus : "") }
  const checks = {
    apiToken: { ok: apiToken }, vault: check(vault, plan.vault), github: check(github, plan.github),
    checkpoints: check(checkpoints, plan.checkpoints), settings: check(settings, plan.settings), identity,
  }
  return { ok: plan.ok, checks, status: plan.status, headers: health.headers }
}

const table = workerRoutesBackend.workerRouteStep("dispatch")
const prefixes = Object.entries(table.prefixes)
export function workerDestination(pathname: string): Destination {
  if (Object.hasOwn(table.exact, pathname)) return table.exact[pathname] ?? table.fallback
  for (const [prefix, destination] of prefixes) {
    if (pathname.startsWith(prefix)) return destination
  }
  return table.fallback
}

const access = workerRoutesBackend.workerRouteStep("access")
export function matchesAgentTool(path: string): boolean {
  return typeof path === "string" && access.agentPaths.includes(path)
}

export const beforeAuth = access.beforeAuth

export function preAuthProbes(destination: Exclude<Bounded, "agent">, url: URL) {
  const route = destination === "api" && matchesAgentTool(url.pathname) ? "agent" : destination
  return beforeAuth[route]
}

/** Preserve safeDecode's single leading BOM removal without sharing IDs with Wasm. */
export function interactionPlan(method: string, suffix: string[]) {
  const [kind, rawID, action] = suffix
  const rule = access.interactions.find(item =>
    item.method === method && item.kind === kind && item.length === suffix.length && item.action === action)
  if (!rule) return null
  if (rawID === undefined) return { url: rule.url }
  try {
    const id = decodeURIComponent(rawID).replace(/^\uFEFF/, "")
    return id ? { url: rule.url + encodeURIComponent(id) + (action ? "/" + action : "") } : null
  } catch {
    return null
  }
}

export function conversationPath(pathname: string) {
  const parts = pathname.split("/").filter(Boolean)
  const scoped = parts.slice(0, 2).join("/") === access.conversation && Boolean(parts[2])
  return { scoped, suffix: parts.slice(3) }
}

function restricted(request: Pick<Request, "method">, scoped: boolean, suffix: string[], path: string) {
  if (scoped && interactionPlan(request.method, suffix)) return true
  return request.method === access.restricted.method && path === access.restricted.suffix
}

function deniedAccess(request: Pick<Request, "method">, pathname: string, authority: Authority) {
  const { gates } = access.actors[authority]
  if (!gates.length) return
  const { scoped, suffix } = conversationPath(pathname)
  const path = "/" + suffix.join("/")
  for (const gate of gates) {
    if (gate === "setup") {
      if (scoped && path === access.setup.suffix) return access.setup
      continue
    }
    if (restricted(request, scoped, suffix, path)) return access.restricted
  }
  return undefined
}

export function workerAccess(request: Pick<Request, "method">, pathname: string, authority: Authority) {
  const denied = deniedAccess(request, pathname, authority)
  if (denied) return denied
  if (pathname === access.session.path && request.method === access.session.method) return "context"
  if (pathname === access.select) return "select"
  return access.actors[authority]
}

type Segment = { length: number; name: string }
const forwarding = workerRoutesBackend.workerRouteStep("forwarding")
const operations = new Map(Object.entries(forwarding.operations))

export function conversationEffects(suffix: string[]) {
  const matches = (rule: Segment) => suffix.length === rule.length && suffix[0] === rule.name
  const { intake, workspace, message, events, deletion, permission, missing } = forwarding
  return {
    intake: matches(intake),
    workspace: suffix[0] === workspace ? operations.get(String(suffix[1])) : undefined,
    message: (method: string) => method === message.method && matches(message),
    events: (method: string) => method === events.method && matches(events) && events,
    deletion: (method: string) => method === deletion.method && suffix.length === deletion.length && deletion,
    permission: (method: string) => method === permission.method && matches(permission),
    missing,
  }
}
