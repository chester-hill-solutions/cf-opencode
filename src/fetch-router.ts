export type RequestTrace = { requestID: string; status: number }

interface FetchPolicy {
  trace?(entry: RequestTrace): void
  preflight?(url: URL): Response | undefined
  /** Preserve typed failures owned by the host without serializing them to clients. */
  propagate?(error: unknown): boolean
}

function traceRequest(policy: FetchPolicy, entry: RequestTrace) {
  try { policy.trace?.(entry) } catch { /* Diagnostics are best effort. */ }
}

/** Host-neutral ingress. Never trust a caller's correlation ID or log the URL, body or exception. */
export async function routeFetch(request: Request, dispatch: (url: URL) => Promise<Response>,
  policy: FetchPolicy = {}): Promise<Response> {
  const requestID = crypto.randomUUID()
  let response: Response
  try {
    const url = new URL(request.url)
    response = policy.preflight?.(url) ?? (url.pathname === "/health" ? new Response("ok") : await dispatch(url))
  } catch (error) {
    if (policy.propagate?.(error)) throw error
    response = Response.json({ error: "request unavailable" }, { status: 503, headers: { "cache-control": "no-store" } })
  }
  traceRequest(policy, { requestID, status: response.status })
  if (response.status === 101) return response
  const result = new Response(response.body, response)
  result.headers.set("x-request-id", requestID)
  return result
}

export interface ConversationRoutes {
  submit(): Promise<Response>
  replay(): Promise<Response>
  events(headers: Headers): Promise<Response>
  turns(suffix: string[]): Promise<Response> | Response | undefined
}

/** Called only after the host authorizes the exact conversation and operation. */
export function routeConversation(request: Request, suffix: string[], host: ConversationRoutes) {
  if (suffix.join("/") === "messages/replay") {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
    return host.replay()
  }
  if (request.method === "POST" && suffix.join("/") === "messages") return host.submit()
  if (request.method === "GET" && suffix.length === 1 && suffix[0] === "events") {
    const headers = new Headers({ accept: "text/event-stream" })
    const lastEventID = request.headers.get("last-event-id")
    if (lastEventID !== null) headers.set("last-event-id", lastEventID)
    return host.events(headers)
  }
  if (request.method === "GET") return host.turns(suffix)
  return undefined
}

export function messageTextError(body: Record<string, unknown>): string | undefined {
  if (body.text === undefined) return "text is required"
  if (typeof body.text !== "string" || !body.text.trim()) return "empty message"
  return undefined
}
