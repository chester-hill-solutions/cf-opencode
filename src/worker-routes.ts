/**
 * Route helpers shared by the Worker entry point. They are deliberately
 * dependency-free apart from the forwarded DO handle, so `index.ts` keeps the
 * route table and nothing else.
 */

import { extensionOwnerHeader, extensionPrefix } from "./conversation/work-extension"
import { BROWSER_QUESTIONS_HEADER, type BrowserQuestionAccess } from "./questions"
import { bearerAuthorized } from "./control-auth"
import type { Env } from "./env"
import { safeDecode } from "./conversation-key"

export { KEY_PATTERN, safeDecode } from "./conversation-key"

export type SettingsFetch = (path: string, body?: unknown, method?: string) => Promise<Response>

/** Settings DO is global and owns the conversation registry. */
export async function settingsDo(env: { SETTINGS: { getByName(name: string): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> } } }, path: string, body?: unknown, method?: string): Promise<Response> {
  return env.SETTINGS.getByName("global").fetch(`https://settings${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
  if (suffix[0] !== "turns") return undefined
  if (suffix.length === 1) return conversation.fetch("https://conversation/turns")
  const reply = suffix.length === 3 && suffix[2] === "reply"
  if (suffix.length !== 2 && !reply) return undefined
  const turnID = safeDecode(suffix[1] ?? "")
  if (!turnID) return Response.json({ error: "invalid turn id" }, { status: 400 })
  const path = `https://conversation/turns/${encodeURIComponent(turnID)}`
  if (reply) return conversation.fetch(`${path}/reply`)
  recordConversation()
  return conversation.fetch(path)
}

/** Alert history: the reads and the explicit clear both belong to Settings. */
export function alertsRoute(
  settings: SettingsFetch,
  url: URL,
  parts: string[],
  request: Request,
): Promise<Response> | undefined {
  if (parts[1] !== "alerts") return undefined
  if (request.method === "GET") return settings(`/alerts${url.search}`)
  if (request.method === "DELETE") return settings(`/alerts${url.search}`, undefined, "DELETE")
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

function conversationPostPath(suffix: string[]): string | undefined {
  const [kind, rawID, action] = suffix
  const id = safeDecode(rawID ?? "")
  if (!id) return undefined
  if (kind === "questions" && suffix.length === 2) return `/questions/${encodeURIComponent(id)}`
  if (kind === "turns" && suffix.length === 3 && action === "cancel") return `/turns/${encodeURIComponent(id)}/cancel`
  return undefined
}

const questionsPath = "/questions"

function conversationInteractionPath(method: string, suffix: string[]): string | undefined {
  if (method === "GET" && suffix.length === 1 && suffix[0] === "questions") return questionsPath
  return method === "POST" ? conversationPostPath(suffix) : undefined
}

export function isConversationInteractionRequest(request: Request, url: URL): boolean {
  const parts = url.pathname.split("/").filter(Boolean)
  if (parts[0] !== "api" || parts[1] !== "conversations" || !parts[2]) return false
  return conversationInteractionPath(request.method, parts.slice(3)) !== undefined
}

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
  const path = conversationInteractionPath(request.method, suffix)
  if (!path) return undefined
  record()
  const headers: Record<string, string> = { ...(request.method === "POST" ? callerHeaders ?? {} : {}) }
  if (questions && suffix[0] === "questions") headers[BROWSER_QUESTIONS_HEADER] = questions
  const body = request.method === "POST" ? await request.text() : undefined
  await stampExtension(headers, path, extensionOwner)
  if (request.method === "GET") return conversation.fetch(`https://conversation${path}`, { headers })
  return conversation.fetch(`https://conversation${path}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body,
  })
}

/** Decode `a/b/c` path segments, refusing anything that could escape the route. */
export function decodePathSegments(parts: string[]): string | undefined {
  const decoded: string[] = []
  for (const value of parts) {
    const part = safeDecode(value)
    if (part === undefined) return undefined
    if (part === "." || part === ".." || part.includes("/") || part.includes("\\")) return undefined
    decoded.push(part)
  }
  return "/" + decoded.join("/")
}
