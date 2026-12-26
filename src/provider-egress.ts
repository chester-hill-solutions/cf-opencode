import { hashOpaqueToken } from "@chester-hill-solutions/auth"
import { Buffer } from "node:buffer"
import { timingSafeEqual } from "node:crypto"
import { githubReviewWebhookBackend } from "./blood/api-github-review-webhook"
import { config, Guard, providerEgressBackend as policy } from "./blood/api-provider-egress"

export const PROVIDER_PROXY_HOST = config.host
export const PROVIDER_PROXY_PATH = config.path
export const PROVIDER_PROXY_ID = config.id
export const PROVIDER_PROXY_TTL_MS = config.ttl

function upstreamTarget(override: string | undefined): string | undefined {
  if (override === undefined) return config.url
  try {
    const url = new URL(override)
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash ? url.href : undefined
  } catch { return undefined }
}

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
  if (!policy.grant(!!conversationID, !!model, Number.isFinite(now))) throw new Error(config.grantError)
  const random = crypto.getRandomValues(new Uint8Array(32))
  const token = config.prefix + Buffer.from(random).toString("hex")
  return {
    token,
    scope: {
      version: 1,
      conversationID,
      model,
      tokenSHA256: await hashOpaqueToken(token),
      expiresAt: now + PROVIDER_PROXY_TTL_MS,
    },
  }
}

function jsonError(code: number): Response {
  const { status, error } = policy.reply(code)
  return Response.json({ error }, {
    status,
    headers: { "cache-control": config.cache },
  })
}

function scopeError(scope: ProviderProxyScope, now: number): number {
  // Each field may be an accessor. Stop at the first refusal, including on recheck.
  return policy.guard(Guard.scope, !!scope) ||
    policy.guard(Guard.scope, scope.version === 1) ||
    policy.guard(Guard.scope, typeof scope.conversationID === "string" && scope.conversationID.length > 0) ||
    policy.guard(Guard.scope, typeof scope.model === "string" && scope.model.length > 0) ||
    policy.guard(Guard.scope, /^[0-9a-f]{64}$/.test(scope.tokenSHA256)) ||
    policy.guard(Guard.scope, Number.isFinite(scope.expiresAt)) ||
    policy.guard(Guard.scope, policy.active(now, scope.expiresAt))
}

async function readBoundedBody(request: Request): Promise<Uint8Array | Response> {
  if (!request.body) return jsonError(policy.guard(Guard.body, false))
  const contentLength = request.headers.get("content-length")
  const declared = policy.guard(Guard.declared, Number(contentLength))
  if (declared) {
    await request.body.cancel().catch(() => {})
    return jsonError(declared)
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      const received = policy.guard(Guard.received, size)
      if (received) {
        await reader.cancel().catch(() => {})
        return jsonError(received)
      }
      chunks.push(value)
    }
  } catch {
    await reader.cancel().catch(() => {})
    return jsonError(policy.guard(Guard.body, false))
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

function jsonMedia(header: string | null): boolean {
  // Strip parameters and reject anything outside the JSON media type alphabet
  // before the shared validator sees it (including arbitrary opaque tokens).
  const media = header?.split(";", 1)[0]?.trim()
  return media?.length === config.json.length && /^[applicationjson/]+$/i.test(media) &&
    githubReviewWebhookBackend.githubReviewWebhookContentTypeValid(media)
}

async function checkEnvelope(request: Request, scope: ProviderProxyScope) {
  const endpoint = policy.guard(Guard.endpoint, exactProxyURL(request))
  if (endpoint) return jsonError(endpoint)
  const method = policy.guard(Guard.method, request.method === config.method)
  if (method) return jsonError(method)

  const mime = policy.guard(Guard.mime, jsonMedia(request.headers.get("content-type")))
  if (mime) return jsonError(mime)

  const token = authorizedToken(request.headers.get("authorization"))
  let matched = false
  if (token) {
    const candidate = Buffer.from(await hashOpaqueToken(token))
    const stored = Buffer.from(scope.tokenSHA256)
    matched = candidate.length === stored.length && timingSafeEqual(candidate, stored)
  }
  const authorization = policy.guard(Guard.authorization, matched)
  return authorization ? jsonError(authorization) : undefined
}

async function checkPayload(request: Request, scope: ProviderProxyScope) {
  const body = await readBoundedBody(request)
  if (body instanceof Response) return body
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body))
  } catch {
    return jsonError(policy.guard(Guard.decoded, false))
  }
  const object = policy.guard(Guard.object, !!parsed && typeof parsed === "object" && !Array.isArray(parsed))
  if (object) return jsonError(object)
  const payload = parsed as Record<string, unknown>
  const model = policy.guard(Guard.model, payload.model === scope.model)
  if (model) return jsonError(model)
  const stream = policy.guard(Guard.stream, payload.stream === undefined || typeof payload.stream === "boolean")
  if (stream) return jsonError(stream)
  return payload
}

/** Validate the scoped transport before either fixed provider path can run. */
export async function authorizeProviderRequest(
  request: Request,
  scope: ProviderProxyScope,
  ports: Pick<ProviderProxyPorts, "now"> = {},
): Promise<Response | Record<string, unknown>> {
  const now = ports.now?.() ?? Date.now()
  const initial = scopeError(scope, now)
  if (initial) return jsonError(initial)
  const error = await checkEnvelope(request, scope)
  if (error) return error
  const payload = await checkPayload(request, scope)
  if (payload instanceof Response) return payload
  const final = scopeError(scope, ports.now?.() ?? Date.now())
  if (final) return jsonError(final)

  return payload
}

function buildOutbound(request: Request, payload: Record<string, unknown>, credential: string, ports: ProviderProxyPorts): Request {
  const target = upstreamTarget(ports.upstream)
  if (!target) throw new Error("provider unavailable")
  const headers = new Headers({
    "content-type": config.json,
    authorization: `Bearer ${credential}`,
    accept: payload.stream === true ? config.events : config.json,
  })
  const body = ports.model ? JSON.stringify({ ...payload, model: ports.model }) : JSON.stringify(payload)
  return new Request(target, { method: config.method, headers, body, redirect: config.redirect, signal: request.signal })
}

async function providerCredential(ports: ProviderProxyPorts) {
  let credential: string | undefined
  try {
    credential = await ports.credential()
  } catch {
    return jsonError(policy.guard(Guard.credential, 0))
  }
  const unavailable = policy.guard(Guard.credential, credential && /^[\x21-\x7e]+$/.test(credential) ? credential.length : 0)
  if (unavailable || !credential) return jsonError(unavailable)
  return credential
}

export async function proxyProviderRequest(
  request: Request,
  scope: ProviderProxyScope,
  ports: ProviderProxyPorts,
): Promise<Response> {
  const payload = await authorizeProviderRequest(request, scope, ports)
  if (payload instanceof Response) return payload
  const credential = await providerCredential(ports)
  if (credential instanceof Response) return credential
  const expired = scopeError(scope, ports.now?.() ?? Date.now())
  if (expired) return jsonError(expired)

  let outbound: Request
  try {
    outbound = buildOutbound(request, payload, credential, ports)
  } catch {
    return jsonError(policy.guard(Guard.credential, 0))
  }

  let upstream: Response
  try {
    upstream = await ports.fetch(outbound)
  } catch {
    return jsonError(policy.guard(Guard.credential, 0))
  }

  return upstreamResponse(upstream)
}

async function upstreamResponse(upstream: Response): Promise<Response> {
  if (policy.success(upstream)) {
    const responseHeaders = new Headers({ "cache-control": config.cache })
    const responseType = upstream.headers.get("content-type")
    if (responseType !== null) responseHeaders.set("content-type", responseType)
    return new Response(policy.empty(upstream) ? null : upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    })
  }

  await upstream.body?.cancel().catch(() => {})
  return jsonError(policy.guard(Guard.upstream, upstream.status))
}
