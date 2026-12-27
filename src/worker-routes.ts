/** Host effects for the shared Worker route decisions in worker_routes.blood. */
import { workerRoutesBackend as backend } from "./blood/api-worker-routes"
import { conversationPath, interactionPlan } from "./blood/api-worker-routes"
import { extensionOwnerHeader, extensionPrefix } from "./conversation/work-extension"
import { BROWSER_QUESTIONS_HEADER, type BrowserQuestionAccess } from "./questions"
import { bearerAuthorized } from "./control-auth"
import type { Env } from "./env"
import { safeDecode } from "./conversation-key"

const step = backend.workerRouteStep

export { KEY_PATTERN, safeDecode } from "./conversation-key"

export type SettingsFetch = (path: string, body?: unknown, method?: string) => Promise<Response>

/** Settings DO is global and owns the conversation registry. */
export async function settingsDo(env: { SETTINGS: { getByName(name: string): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> } } }, path: string, body?: unknown, method?: string): Promise<Response> {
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
  if (read !== "method") return settings(read.path + url.search)
  const clear = step("alertClear", request.method)
  if (clear) return settings(clear.path + url.search, undefined, clear.method)
  return undefined
}

/** Shared operator bearer policy for operator-admin routes served before the main table. */
export function authorizeApiToken(request: Request, env: Pick<Env, "OPERATOR_TOKEN">): Response | undefined {
  if (!env.OPERATOR_TOKEN) return Response.json({ error: "OPERATOR_TOKEN is not configured", code: "operator_token_not_configured" }, { status: 503 })
  if (!bearerAuthorized(request.headers.get("authorization") ?? "", env.OPERATOR_TOKEN)) {
    return Response.json({ error: "unauthorized" }, { status: 401 })
  }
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

export function isConversationInteractionRequest(request: Request, url: URL): boolean {
  const { scoped, suffix } = conversationPath(url.pathname)
  return scoped && interactionPlan(request.method, suffix) !== null
}

const questionsPath = "/questions"

async function stampExtension(headers: Record<string, string>, path: string, load?: () => Promise<string | undefined>) {
  if (headers[BROWSER_QUESTIONS_HEADER] !== "manager" || !load) return
  if (path !== questionsPath && !path.startsWith("/questions/" + extensionPrefix)) return
  const owner = await load()
  if (owner) headers[extensionOwnerHeader] = owner
}

/** The shared API gate authorizes the tenant and checks CSRF before this handler runs. */
export async function conversationInteractionsRoute(
  request: Request,
  suffix: string[],
  conversation: ConversationHandle,
  { record, questions, callerHeaders, extensionOwner }: { record(): void; extensionOwner?(): Promise<string | undefined>; questions?: BrowserQuestionAccess; callerHeaders?: Record<string, string> },
): Promise<Response | undefined> {
  const plan = interactionPlan(request.method, suffix)
  if (!plan) return undefined
  record()
  const headers: Record<string, string> = { ...(request.method === "POST" ? callerHeaders ?? {} : {}) }
  if (questions && suffix[0] === "questions") headers[BROWSER_QUESTIONS_HEADER] = questions
  const body = request.method === "POST" ? await request.text() : undefined
  await stampExtension(headers, plan.url.slice("https://conversation".length), extensionOwner)
  const forward = step("forward", request.method)
  if (forward === "fetch") return conversation.fetch(plan.url, { headers })
  return conversation.fetch(plan.url, {
    method: forward.method,
    headers: { ...headers, ...forward.headers },
    body,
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
