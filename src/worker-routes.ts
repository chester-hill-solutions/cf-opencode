/** Host effects for the shared Worker route decisions in worker_routes.blood. */
import { backend } from "./blood/backend"
import { bearerAuthorized } from "./control-auth"
import type { Env } from "./env"
import { safeDecode } from "./conversation-key"

const step = backend.workerRouteStep

export { KEY_PATTERN, safeDecode } from "./conversation-key"

export type SettingsFetch = (path: string, body?: unknown, method?: string) => Promise<Response>

/** Settings DO is global and owns the conversation registry. */
export async function settingsDo(env: Pick<Env, "SETTINGS">, path: string, body?: unknown, method?: string): Promise<Response> {
  const plan = step("settings", "", Number(body !== undefined) + 2 * Number(method !== undefined && method !== null))
  return env.SETTINGS.getByName("global").fetch(`https://settings${path}`, {
    method: plan.method === "explicit" ? method : plan.method,
    ...(plan.body ? { body: JSON.stringify(body) } : {}),
  })
}

/** The slice of a conversation DO handle a forwarder needs. */
export interface ConversationHandle {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
}

/** Turn inspection reads the DO's own records without starting container work. */
export function turnReadRoute(
  conversation: ConversationHandle,
  suffix: string[],
  recordConversation: () => void,
): Promise<Response> | Response | undefined {
  if (!step("turn", suffix[0])) return undefined
  const next = step("turnLength", "", suffix.length)
  if (typeof next === "object") return conversation.fetch(next.url)
  const action = step(next, "", suffix.length)
  const reply = action && step(action, suffix[2])
  const route = step("turnTarget", reply ?? "", suffix.length)
  if (!route) return undefined
  const plan = step(route, safeDecode(suffix[1] ?? ""))
  if ("error" in plan) return Response.json({ error: plan.error }, { status: plan.status })
  if (plan.effect === "recordFetch") recordConversation()
  return conversation.fetch(plan.url)
}

/** Alert history: the reads and the explicit clear both belong to Settings. */
export function alertsRoute(
  settings: SettingsFetch,
  url: URL,
  parts: string[],
  request: Request,
): Promise<Response> | undefined {
  if (!step("alerts", parts[1])) return undefined
  const read = step("alertRead", request.method)
  if (read !== "method") return settings(read.path)
  const clear = step("alertClear", request.method)
  if (clear) return settings(clear.path + url.search, undefined, clear.method)
  return undefined
}

/** Shared bearer policy for the API routes served before the main table. */
export function authorizeApiToken(request: Request, env: Pick<Env, "API_TOKEN">): Response | undefined {
  const gate = step("token", "", Number(Boolean(env.API_TOKEN)))
  const failure = gate === "verify"
    ? step("verified", "", Number(bearerAuthorized(request.headers.get("authorization") ?? "", env.API_TOKEN ?? "")))
    : gate
  if (failure) return Response.json({ error: failure.error }, { status: failure.status })
  return undefined
}

/** The DO handle every Worker route forwards to, stamped with its own key. */
export function conversationStub(env: Pick<Env, "CONVERSATION">, key: string) {
  const stub = env.CONVERSATION.getByName(key)
  return {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      headers.set("x-conversation-key", key)
      return stub.fetch(input, { ...init, headers })
    },
  }
}

function interactionPlan(method: string, suffix: string[]) {
  const next = step("interaction", method)
  if (!next) return null
  if (next === "length") return step("questionLength", "", suffix.length) ? step("questionList", suffix[0]) : null
  const [kind, rawID, action] = suffix
  const id = safeDecode(rawID ?? "")
  const length = step("post", kind, Number(Boolean(id)))
  if (!length) return null
  const shape = step(length, "", suffix.length)
  const route = shape === "action" ? step("cancelAction", action) : shape
  return route && step(route, id)
}

export function isConversationInteractionRequest(request: Request, url: URL): boolean {
  const parts = url.pathname.split("/").filter(Boolean)
  if (!step("prefix", parts.slice(0, 2).join("/"), Number(Boolean(parts[2])))) return false
  return interactionPlan(request.method, parts.slice(3)) !== null
}

/** The shared API gate authorizes the tenant and checks CSRF before this handler runs. */
export async function conversationInteractionsRoute(
  request: Request,
  suffix: string[],
  conversation: ConversationHandle,
  record: () => void,
): Promise<Response | undefined> {
  const plan = interactionPlan(request.method, suffix)
  if (!plan) return undefined
  record()
  const forward = step("forward", request.method)
  if (forward === "fetch") return conversation.fetch(plan.url)
  return conversation.fetch(plan.url, {
    method: forward.method,
    headers: forward.headers,
    body: await request.text(),
  })
}

/** Decode `a/b/c` path segments, refusing anything that could escape the route. */
export function decodePathSegments(parts: string[]): string | undefined {
  const decoded: string[] = []
  for (const value of parts) {
    const part = safeDecode(value)
    if (part === undefined) return undefined
    if (!step("segment", part)) return undefined
    decoded.push(part)
  }
  return "/" + decoded.join("/")
}
