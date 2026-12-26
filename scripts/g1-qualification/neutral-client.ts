/** Neutral public HTTP/SSE test client. Imports no server modules. */
import {
  DEFAULT_RATE_LIMIT_POLICY, isRateLimitedResponse, retryAfterDelayMs,
  type RateLimitPolicy,
} from "./rate-limit"

export interface NeutralConfig {
  baseUrl: string
  token: string
  beforeSubmit?: () => Promise<void>
  sleep?: (ms: number) => Promise<void>
  fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  rateLimit?: Partial<RateLimitPolicy>
}

export interface NeutralResult {
  status: number
  ok: boolean
  code?: string
  json?: unknown
  text?: string
  retryAfter?: string | null
  attempts?: number
  rateLimited?: boolean
  rateLimitWaitMs?: number
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export interface NeutralSseEvent {
  id?: string
  event?: string
  data?: string
}

function shortCode(value: unknown, pattern?: RegExp): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 80) return undefined
  return pattern === undefined || pattern.test(value) ? value : undefined
}

function stableCode(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as { code?: unknown; error?: unknown }
  const top = shortCode(record.code)
  if (top !== undefined) return top
  const direct = shortCode(record.error, /^[a-z0-9_.-]+$/)
  if (direct !== undefined) return direct
  if (typeof record.error !== "object" || record.error === null) return undefined
  return shortCode((record.error as { code?: unknown }).code)
}

interface NeutralPayload {
  text: string
  json?: unknown
  code?: string
}

async function readPayload(response: Response): Promise<NeutralPayload> {
  const text = await response.text()
  let json: unknown
  try { json = text ? JSON.parse(text) : undefined } catch { json = undefined }
  const code = stableCode(json)
  return { text, ...(json === undefined ? {} : { json }), ...(code === undefined ? {} : { code }) }
}

function neutralResult(
  response: Response,
  payload: NeutralPayload,
  meta: { attempts: number; rateLimited: boolean; waitMs: number; retryAfter?: string | null },
): NeutralResult {
  return {
    status: response.status, ok: response.ok && response.status >= 200 && response.status < 300,
    text: payload.text, attempts: meta.attempts,
    ...(meta.retryAfter === undefined ? {} : { retryAfter: meta.retryAfter }),
    ...(meta.rateLimited ? { rateLimited: true, rateLimitWaitMs: meta.waitMs } : {}),
    ...(payload.code === undefined ? {} : { code: payload.code }),
    ...(payload.json === undefined ? {} : { json: payload.json }),
  }
}

function parseLine(line: string): { field: string; value: string } | undefined {
  if (!line || line.startsWith(":")) return undefined
  const separator = line.indexOf(":")
  const field = separator < 0 ? line : line.slice(0, separator)
  const value = separator < 0 ? "" : line.slice(separator + 1).replace(/^ /, "")
  return { field, value }
}

function parseBlock(block: string): NeutralSseEvent | undefined {
  const event: NeutralSseEvent = {}
  const data: string[] = []
  let hasField = false
  for (const line of block.split(/\r?\n/)) {
    const parsed = parseLine(line)
    if (!parsed) continue
    hasField = true
    if (parsed.field === "id") event.id = parsed.value
    if (parsed.field === "event") event.event = parsed.value
    if (parsed.field === "data") data.push(parsed.value)
  }
  if (!hasField) return undefined
  if (data.length > 0) event.data = data.join("\n")
  return event
}

function parseSse(text: string): NeutralSseEvent[] {
  return text.split(/\n\n+/).map(parseBlock).filter((event): event is NeutralSseEvent => event !== undefined)
}

async function readBoundedStream(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ""
  const decoder = new TextDecoder()
  let text = ""
  for (;;) {
    const chunk = await reader.read().catch(() => ({ done: true as const, value: undefined }))
    if (chunk.done) break
    text += chunk.value ? decoder.decode(chunk.value, { stream: true }) : ""
  }
  return text + decoder.decode()
}

function requestInit(method: "GET" | "POST", body: unknown, headers: Record<string, string>): RequestInit {
  const merged: Record<string, string> = { ...headers }
  if (body !== undefined && merged["content-type"] === undefined) merged["content-type"] = "application/json"
  if (method === "GET") return { method, headers: merged }
  return { method, headers: merged, body: JSON.stringify(body) }
}

export function createNeutralClient(config: NeutralConfig) {
  const base = config.baseUrl.replace(/\/+$/, "")
  const doFetch = config.fetchImpl ?? fetch
  const sleep = config.sleep ?? defaultSleep
  const policy: RateLimitPolicy = {
    maxAttempts: Math.min(4, Math.max(1, Math.trunc(config.rateLimit?.maxAttempts ?? DEFAULT_RATE_LIMIT_POLICY.maxAttempts))),
    maxWaitMs: Math.max(0, config.rateLimit?.maxWaitMs ?? DEFAULT_RATE_LIMIT_POLICY.maxWaitMs),
    fallbackDelayMs: Math.max(0, config.rateLimit?.fallbackDelayMs ?? DEFAULT_RATE_LIMIT_POLICY.fallbackDelayMs),
  }
  const pathFor = (key: string, suffix = "") => `/api/conversations/${encodeURIComponent(key)}${suffix}`
  async function request(method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = {}): Promise<NeutralResult> {
    const merged = { authorization: `Bearer ${config.token}`, ...headers }
    let attempts = 0
    let rateLimited = false
    let waitMs = 0
    let retryAfter: string | null | undefined
    for (;;) {
      attempts += 1
      const response = await doFetch(base + path, requestInit(method, body, merged))
      const payload = await readPayload(response)
      if (!isRateLimitedResponse(response.status, payload.json, payload.code)) {
        return neutralResult(response, payload, { attempts, rateLimited, waitMs, retryAfter })
      }
      const header = response.headers.get("retry-after")
      if (header !== null) retryAfter = header
      if (attempts >= policy.maxAttempts) {
        return neutralResult(response, payload, { attempts, rateLimited, waitMs, retryAfter })
      }
      const delay = retryAfterDelayMs(header, attempts, policy)
      rateLimited = true
      waitMs += delay
      await sleep(delay)
    }
  }
  return {
    request,
    submit: async (key: string, body: unknown) => {
      await config.beforeSubmit?.()
      return request("POST", pathFor(key, "/messages"), body)
    },
    turns: (key: string) => request("GET", pathFor(key, "/turns")),
    status: (key: string, turnID: string) => request("GET", pathFor(key, `/turns/${encodeURIComponent(turnID)}`)),
    cancel: (key: string, turnID: string) => request("POST", pathFor(key, `/turns/${encodeURIComponent(turnID)}/cancel`), {}),
    questions: (key: string) => request("GET", pathFor(key, "/questions")),
    answer: (key: string, questionID: string, body: unknown) =>
      request("POST", pathFor(key, `/questions/${encodeURIComponent(questionID)}`), body),
    events: async (key: string, lastEventId?: string): Promise<{ status: number; events: NeutralSseEvent[]; text: string }> => {
      const headers: Record<string, string> = { authorization: `Bearer ${config.token}`, accept: "text/event-stream" }
      if (lastEventId !== undefined) headers["last-event-id"] = lastEventId
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 3_000)
      try {
        const response = await doFetch(base + pathFor(key, "/events"), { headers, signal: controller.signal })
        const text = await readBoundedStream(response)
        return { status: response.status, events: parseSse(text), text }
      } catch {
        return { status: 0, events: [], text: "" }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}