/** Neutral public HTTP/SSE test client. Imports no server modules. */

export interface NeutralConfig {
  baseUrl: string
  token: string
}

export interface NeutralResult {
  status: number
  ok: boolean
  code?: string
  json?: unknown
  text?: string
}

export interface NeutralSseEvent {
  id?: string
  event?: string
  data?: string
}

function stableCode(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as { code?: unknown; error?: unknown }
  if (typeof record.code === "string" && record.code.length <= 80) return record.code
  if (typeof record.error === "string" && /^[a-z0-9_.-]+$/.test(record.error)) return record.error
  return undefined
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
  const pathFor = (key: string, suffix = "") => `/api/conversations/${encodeURIComponent(key)}${suffix}`
  async function request(method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = {}): Promise<NeutralResult> {
    const merged = { authorization: `Bearer ${config.token}`, ...headers }
    const response = await fetch(base + path, requestInit(method, body, merged))
    const text = await response.text()
    let json: unknown
    try { json = text ? JSON.parse(text) : undefined } catch { json = undefined }
    const result: NeutralResult = {
      status: response.status, ok: response.ok && response.status >= 200 && response.status < 300,
      text,
    }
    const code = stableCode(json)
    if (code !== undefined) result.code = code
    if (json !== undefined) result.json = json
    return result
  }
  return {
    request,
    submit: (key: string, body: unknown) => request("POST", pathFor(key, "/messages"), body),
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
        const response = await fetch(base + pathFor(key, "/events"), { headers, signal: controller.signal })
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