/**
 * Route helpers shared by the Worker entry point. They are deliberately
 * dependency-free apart from the forwarded DO handle, so `index.ts` keeps the
 * route table and nothing else.
 */

import { bearerAuthorized } from "./control-auth"
import type { Env } from "./env"
import { KEY_PATTERN, safeDecode } from "./conversation-key"

export { KEY_PATTERN, safeDecode } from "./conversation-key"

export type SettingsFetch = (path: string, body?: unknown, method?: string) => Promise<Response>

/** Settings DO is global and owns the conversation registry. */
export async function settingsDo(env: Pick<Env, "SETTINGS">, path: string, body?: unknown, method?: string): Promise<Response> {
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
  if (request.method === "GET") return settings("/alerts")
  if (request.method === "DELETE") return settings(`/alerts${url.search}`, undefined, "DELETE")
  return undefined
}

/** Shared bearer policy for the API routes served before the main table. */
export function authorizeApiToken(request: Request, env: Pick<Env, "API_TOKEN">): Response | undefined {
  if (!env.API_TOKEN) return Response.json({ error: "API_TOKEN is not configured" }, { status: 503 })
  if (!bearerAuthorized(request.headers.get("authorization") ?? "", env.API_TOKEN)) {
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

/**
 * `GET /api/conversations/:key/questions`. A read of pending questions; it
 * authenticates like the rest of the API and never starts lifecycle work.
 */
function isQuestionsRead(parts: string[]): boolean {
  return parts.length === 5 && parts[1] === "api" && parts[2] === "conversations" && parts[4] === "questions"
}

export async function questionsRoute(
  request: Request,
  env: Pick<Env, "API_TOKEN" | "CONVERSATION">,
  parts: string[],
  record: () => void,
): Promise<Response | undefined> {
  if (!isQuestionsRead(parts)) return undefined
  const denied = authorizeApiToken(request, env)
  if (denied) return denied
  const key = safeDecode(parts[3] ?? "")
  if (!key || !KEY_PATTERN.test(key)) return Response.json({ error: "invalid conversation key" }, { status: 400 })
  record()
  return conversationStub(env, key).fetch("https://conversation/questions")
}

interface PostTarget { kind: "answer" | "cancel"; key: string; id: string }

function answerTarget(parts: string[]): PostTarget | undefined {
  if (parts.length !== 6 || parts[1] !== "api" || parts[2] !== "conversations" || parts[4] !== "questions") {
    return undefined
  }
  const key = safeDecode(parts[3] ?? "")
  const id = safeDecode(parts[5] ?? "")
  return key && id ? { kind: "answer", key, id } : undefined
}

function cancelTarget(parts: string[]): PostTarget | undefined {
  if (parts.length !== 7 || parts[1] !== "api" || parts[2] !== "conversations" ||
    parts[4] !== "turns" || parts[6] !== "cancel") return undefined
  const key = safeDecode(parts[3] ?? "")
  const id = safeDecode(parts[5] ?? "")
  return key && id ? { kind: "cancel", key, id } : undefined
}

function postTarget(parts: string[]): PostTarget | undefined {
  return answerTarget(parts) ?? cancelTarget(parts)
}

/**
 * `POST /api/conversations/:key/questions/:id` answers one pending permission
 * or form question. The conversation decides first-answer-wins; this only
 * forwards with the same authentication as the rest of the API.
 */
export async function postRoute(
  request: Request,
  env: Pick<Env, "API_TOKEN" | "CONVERSATION">,
  parts: string[],
  record: () => void,
): Promise<Response | undefined> {
  const target = postTarget(parts)
  if (!target) return undefined
  const denied = authorizeApiToken(request, env)
  if (denied) return denied
  if (!KEY_PATTERN.test(target.key)) return Response.json({ error: "invalid conversation key" }, { status: 400 })
  record()
  const path = target.kind === "answer"
    ? `/questions/${encodeURIComponent(target.id)}`
    : `/turns/${encodeURIComponent(target.id)}/cancel`
  return conversationStub(env, target.key).fetch(`https://conversation${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: await request.text(),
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
