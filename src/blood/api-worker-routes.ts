import { callOut, wasm, writePair } from "./runtime.js"

type Failure = { status: 400 | 401 | 503; error: string }
type Read = { effect: "fetch" | "recordFetch"; url: string }
type Interaction = { effect: "recordForward"; url: string }

type Destination = "health" | "collector" | "feedback" | "tickets" | "github" | "callback" |
  "provider" | "automation" | "api" | "branches" | "mcp" | "connect" | "slack"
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

const table = workerRoutesBackend.workerRouteStep("dispatch")
const prefixes = Object.entries(table.prefixes)
export function workerDestination(pathname: string): Destination {
  if (Object.hasOwn(table.exact, pathname)) return table.exact[pathname] ?? table.fallback
  for (const [prefix, destination] of prefixes) {
    if (pathname.startsWith(prefix)) return destination
  }
  return table.fallback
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
