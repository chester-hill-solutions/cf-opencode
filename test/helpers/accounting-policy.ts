import type { Conversation } from "../../src/conversation"
import { usageLogResponse, type UsageLogMessage } from "./usage-log"
import {
  ACCOUNTING_POLICY_CONFIG,
  ACCOUNTING_POLICY_ID,
} from "../../src/accounting-policy"

export const accountingPolicyStart = {
  ok: true,
  accountingPolicy: ACCOUNTING_POLICY_ID,
  opencodeGeneration: "test-opencode-generation",
  eventPersistence: true,
}

export const accountingPolicyConfig = [
  {
    type: "document",
    info: ACCOUNTING_POLICY_CONFIG,
  },
]

type FixturePermission = {
  id: string
  sessionID: string
  action: string
  resources: string[]
  approved: () => boolean
  expired?: () => boolean
  loseReply?: () => boolean
  onReply: (decision: unknown) => void
}

function permissionList(permission: FixturePermission | undefined) {
  return Response.json({ data: permission && !permission.approved() && !permission.expired?.() ? [{
    id: permission.id, action: permission.action, resources: permission.resources,
  }] : [] })
}

function expiredPermission(permission: FixturePermission) {
  if (!permission.expired?.()) return undefined
  return Response.json({ _tag: "PermissionNotFoundError", requestID: permission.id, message: "gone" }, { status: 404 })
}

function permissionRoute(route: string, request: Request, permission: FixturePermission | undefined, action: (kind: "get" | "reply") => void) {
  if (route === "/api/session/ses_1/permission") return permissionList(permission)
  if (!permission || !route.startsWith(`/api/session/ses_1/permission/${permission.id}`)) return undefined
  if (route.endsWith("/reply")) return request.json<{ decision?: unknown }>().then(({ decision }) => {
    action("reply")
    const gone = expiredPermission(permission)
    if (gone) return gone
    permission.onReply(decision)
    if (permission.loseReply?.()) throw new Error("Lost permission acknowledgement")
    return new Response(null, { status: 204 })
  })
  if (route === `/api/session/ses_1/permission/${permission.id}`) {
    action("get")
    return expiredPermission(permission) ?? Response.json({ data: permission })
  }
  return undefined
}

function runtimeResponse(route: string, request: Request, fixture: {
  context: () => UsageLogMessage[]
  fault?: "lose-reply" | "refuse-session" | "capacity"
  prompts: string[]
}) {
  const { context, fault, prompts } = fixture
  switch (route) {
    case "/checkpoint":
    case "/api/session/ses_1/model": return new Response(null, { status: 204 })
    case "/api/session/ses_1/prompt": return request.json<{ id: string }>().then(({ id }) => {
      prompts.push(id)
      if (fault === "lose-reply") throw new Error("Lost prompt acknowledgement")
      return Response.json({ data: {} })
    })
    case "/api/session/ses_1/context": return Response.json({ data: context() })
    case "/api/experimental/session/ses_1/log": return usageLogResponse(request, "ses_1", context())
    default: return Response.json({ data: [] })
  }
}

export function accountingRuntime(messages: (promptID: string) => UsageLogMessage[], fault?: "lose-reply" | "refuse-session" | "capacity", permission?: FixturePermission) {
  const prompts: string[] = []
  let liveGets = 0
  let replies = 0
  const context = () => prompts[0] ? messages(prompts[0]) : []
  const fixed = new Map<string, unknown>([
    ["/status", { initialized: true }], ["/start", accountingPolicyStart], ["/configure", { ok: true }],
    ["/api/config", accountingPolicyConfig], ["/api/session", { data: { id: "ses_1" } }],
    ["/api/session/ses_1", { data: { id: "ses_1" } }],
  ])
  const transport: NonNullable<Conversation["transport"]> = () => ({ async fetch(request) {
    const req = new Request(request)
    const route = new URL(req.url).pathname
    if (fault === "refuse-session" && route === "/api/session") throw new Error("offline runtime unavailable")
    if (fault === "capacity" && route === "/api/session") throw new Error("container capacity reached")
    if (fixed.has(route)) return Response.json(fixed.get(route))
    const permissionResponse = await permissionRoute(route, req, permission, kind => {
      if (kind === "reply") replies++
      else liveGets++
    })
    if (permissionResponse) return permissionResponse
    return runtimeResponse(route, req, { context, fault, prompts })
  } })
  return { transport, prompts, count: () => prompts.length, liveGets: () => liveGets, replies: () => replies }
}
