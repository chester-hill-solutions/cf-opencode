import { bytesToHex, constantTimeEqual, sha256Hex } from "./control-auth"

export const PROVIDER_PROXY_HOST = "provider.aboiteau"
export const PROVIDER_PROXY_PATH = "/v1/chat/completions"
export const PROVIDER_PROXY_ID = "aboiteau-proxy"
export const PROVIDER_PROXY_TTL_MS = 900_000

const PROVIDER_API_URL = "https://api.openai.com/v1/chat/completions"
const MAX_BODY_BYTES = 1024 * 1024

function upstreamTarget(override: string | undefined): string | undefined {
  if (override === undefined) return PROVIDER_API_URL
  try {
    const url = new URL(override)
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash ? url.href : undefined
  } catch { return undefined }
}
const TOKEN_PREFIX = "prx_"

export interface ProviderProxyScope {
  version: 1
  conversationID: string
  model: string
  tokenSHA256: string
  expiresAt: number
}

export interface ProviderProxyPorts {
  credential(): Promise<string | undefined>
  fetch(request: Request): Promise<Response>
  now?(): number
  /** Portable override: fixed https upstream; Worker never sets this. */
  upstream?: string
  /** Portable override: real provider model sent upstream for the scoped alias. */
  model?: string
}

export async function createProviderProxyGrant(
  conversationID: string,
  model: string,
  now = Date.now(),
): Promise<{ scope: ProviderProxyScope; token: string }> {
  if (!conversationID || !model || !Number.isFinite(now)) throw new Error("invalid provider proxy grant scope")
  const random = crypto.getRandomValues(new Uint8Array(32))
  const token = TOKEN_PREFIX + bytesToHex(random)
  return {
    token,
    scope: {
      version: 1,
      conversationID,
      model,
      tokenSHA256: await sha256Hex(token),
      expiresAt: now + PROVIDER_PROXY_TTL_MS,
    },
  }
}

function jsonError(status: number, message: string): Response {
  return Response.json({ error: message }, {
    status,
    headers: { "cache-control": "no-store" },
  })
}

function validScope(scope: ProviderProxyScope, now: number): boolean {
  return !!scope && scope.version === 1 && typeof scope.conversationID === "string" && scope.conversationID.length > 0 &&
    typeof scope.model === "string" && scope.model.length > 0 && /^[0-9a-f]{64}$/.test(scope.tokenSHA256) &&
    Number.isFinite(scope.expiresAt) && now < scope.expiresAt
}

async function readBoundedBody(request: Request): Promise<Uint8Array | Response> {
  if (!request.body) return jsonError(400, "invalid request body")
  const contentLength = request.headers.get("content-length")
  if (contentLength !== null && Number.isFinite(Number(contentLength)) && Number(contentLength) > MAX_BODY_BYTES) {
    await request.body.cancel().catch(() => {})
    return jsonError(413, "request body too large")
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {})
        return jsonError(413, "request body too large")
      }
      chunks.push(value)
    }
  } catch {
    await reader.cancel().catch(() => {})
    return jsonError(400, "invalid request body")
  } finally {
    reader.releaseLock()
  }

  const body = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

function exactProxyURL(request: Request): boolean {
  try {
    const url = new URL(request.url)
    if (url.href !== `http://${PROVIDER_PROXY_HOST}${PROVIDER_PROXY_PATH}` ||
      url.username || url.password || url.search || url.hash || url.port) return false
    const host = request.headers.get("host")
    return host === null || host.toLowerCase() === PROVIDER_PROXY_HOST
  } catch {
    return false
  }
}

function authorizedToken(header: string | null): string | undefined {
  if (!header?.startsWith("Bearer ")) return undefined
  const token = header.slice("Bearer ".length)
  if (!/^prx_[0-9a-f]{64}$/.test(token)) return undefined
  return token
}

async function checkEnvelope(request: Request, scope: ProviderProxyScope) {
  if (!exactProxyURL(request)) return jsonError(404, "provider proxy endpoint not found")
  if (request.method !== "POST") return jsonError(405, "method not allowed")

  const contentType = request.headers.get("content-type")
  if (!contentType || contentType.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return jsonError(415, "content type must be application/json")
  }

  const token = authorizedToken(request.headers.get("authorization"))
  if (!token || !constantTimeEqual(await sha256Hex(token), scope.tokenSHA256)) {
    return jsonError(401, "invalid provider proxy authorization")
  }
  return undefined
}

async function checkPayload(request: Request, scope: ProviderProxyScope) {
  const body = await readBoundedBody(request)
  if (body instanceof Response) return body
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body))
  } catch {
    return jsonError(400, "invalid JSON request body")
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonError(400, "request body must be a JSON object")
  }
  const payload = parsed as Record<string, unknown>
  if (payload.model !== scope.model) {
    return jsonError(403, "model is outside provider proxy scope")
  }
  if (payload.stream !== undefined && typeof payload.stream !== "boolean") {
    return jsonError(400, "stream must be a boolean")
  }
  return payload
}

/** Validate the scoped transport before either fixed provider path can run. */
export async function authorizeProviderRequest(
  request: Request,
  scope: ProviderProxyScope,
  ports: Pick<ProviderProxyPorts, "now"> = {},
): Promise<Response | Record<string, unknown>> {
  const now = ports.now?.() ?? Date.now()
  if (!validScope(scope, now)) return jsonError(403, "provider proxy grant expired or invalid")
  const error = await checkEnvelope(request, scope)
  if (error) return error
  const payload = await checkPayload(request, scope)
  if (payload instanceof Response) return payload
  if (!validScope(scope, ports.now?.() ?? Date.now())) {
    return jsonError(403, "provider proxy grant expired or invalid")
  }

  return payload
}

function buildOutbound(request: Request, payload: Record<string, unknown>, credential: string, ports: ProviderProxyPorts): Request {
  const target = upstreamTarget(ports.upstream)
  if (!target) throw new Error("provider unavailable")
  const headers = new Headers({
    "content-type": "application/json",
    authorization: `Bearer ${credential}`,
    accept: payload.stream === true ? "text/event-stream" : "application/json",
  })
  const body = ports.model ? JSON.stringify({ ...payload, model: ports.model }) : JSON.stringify(payload)
  return new Request(target, { method: "POST", headers, body, redirect: "manual", signal: request.signal })
}

export async function proxyProviderRequest(
  request: Request,
  scope: ProviderProxyScope,
  ports: ProviderProxyPorts,
): Promise<Response> {
  const payload = await authorizeProviderRequest(request, scope, ports)
  if (payload instanceof Response) return payload
  let credential: string | undefined
  try {
    credential = await ports.credential()
  } catch {
    return jsonError(503, "provider unavailable")
  }
  if (!credential || !/^[\x21-\x7e]{1,4096}$/.test(credential)) return jsonError(503, "provider unavailable")

  if (!validScope(scope, ports.now?.() ?? Date.now())) return jsonError(403, "provider proxy grant expired or invalid")

  let outbound: Request
  try {
    outbound = buildOutbound(request, payload, credential, ports)
  } catch {
    return jsonError(503, "provider unavailable")
  }

  let upstream: Response
  try {
    upstream = await ports.fetch(outbound)
  } catch {
    return jsonError(503, "provider unavailable")
  }

  if (upstream.status >= 200 && upstream.status < 300) {
    const responseHeaders = new Headers({ "cache-control": "no-store" })
    const responseType = upstream.headers.get("content-type")
    if (responseType !== null) responseHeaders.set("content-type", responseType)
    return new Response(upstream.status === 204 || upstream.status === 205 ? null : upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    })
  }

  await upstream.body?.cancel().catch(() => {})
  return jsonError(upstream.status === 429 ? 429 : 502, "provider unavailable")
}
