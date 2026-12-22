import type { Env } from "../env"
import { sha256Hex } from "../control-auth"
import { readBoundedJsonResponse } from "../http-json"
import { enforceRateLimit } from "../rate-limit"
import { authenticateProvider, checkGrant, type ProviderGrant } from "./keys"
import { jobPath, jobPrefix, type Command } from "./jobs"
import { normalizeProviderRequest, serializeProviderReply } from "./protocol"
import { providerError, type ProviderInput, type ProviderKind, type ProviderRecord } from "./types"

const noStore = { "cache-control": "no-store" }
const missing = () => providerError(404, "not_found", "Unknown provider endpoint.")
const invalid = (message: string) => providerError(400, "invalid_request", message)
const tooLarge = () => providerError(413, "request_too_large", "Limit the request to 64 KiB.")
const limit = 65_536
export const providerPath = /^\/v1(?:\/|$)/

export function providerIngressError(url: URL, response: Response) {
  if (!providerPath.test(url.pathname)) return response
  if (response.status === 413) return tooLarge()
  if (response.status === 408) return providerError(408, "request_timeout", "The request body timed out.")
  return invalid("Invalid request body.")
}

function models(grant: ProviderGrant, path: string) {
  const model = { id: grant.alias, object: "model", created: Math.floor(grant.createdAt / 1000), owned_by: "aboiteau" }
  if (path === "/v1/models") return Response.json({ object: "list", data: [model] }, { headers: noStore })
  return path === "/v1/models/" + grant.alias ? Response.json(model, { headers: noStore }) : missing()
}

async function command(env: Env, id: string, body: Command): Promise<ProviderRecord | Response> {
  const response = await env.SETTINGS.getByName(jobPrefix + id).fetch("https://settings" + jobPath, {
    method: "POST", body: JSON.stringify(body),
  })
  if (!response.ok) return response
  const record = await response.json<ProviderRecord>()
  if (record.id !== id || record.alias !== body.grant.alias) throw new Error("Invalid response scope")
  return record
}

async function deliver(env: Env, grant: ProviderGrant, record: ProviderRecord, stream: boolean) {
  const current = await checkGrant(env, grant)
  if (current instanceof Response) return current
  if (record.error?.code === "budget_exceeded" && !record.background) return providerError(429, "insufficient_quota", record.error.message)
  if (record.kind === "chat" && record.error?.code === "requires_action") return providerError(409, "requires_action", record.error.message)
  return serializeProviderReply(record, stream)
}

type PollWait = { signal: AbortSignal; deadline: number; polled?: boolean }

export async function waitForProviderPoll(wait: PollWait) {
  const remaining = wait.deadline - Date.now()
  if (wait.signal.aborted || remaining <= 0) return false
  // Check once early for a fast completion, then keep the one-second cadence.
  const delay = Math.min(remaining, wait.polled ? 1000 : 100)
  await new Promise(resolve => setTimeout(resolve, delay))
  return !wait.signal.aborted && Date.now() < wait.deadline
}

async function waitForResult(env: Env, grant: ProviderGrant, value: ProviderRecord,
  wait: PollWait & { input: ProviderInput; keyed: boolean }): Promise<Response> {
  if (wait.input.background || !["queued", "in_progress"].includes(value.status)) return deliver(env, grant, value, wait.input.stream)
  if (!await waitForProviderPoll(wait)) return providerError(504, "request_timeout",
    wait.keyed ? "The request may still be running. Retry with the original Idempotency-Key." :
      "The request may still be running. Retrying without an original Idempotency-Key can duplicate work.")
  const updated = await command(env, value.id, { grant, action: "poll" })
  return updated instanceof Response ? updated : waitForResult(env, grant, updated, { ...wait, polled: true })
}

async function parse(request: Request, kind: ProviderKind, grant: ProviderGrant) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
    return providerError(415, "unsupported_media_type", "Send application/json.")
  }
  if (Number(request.headers.get("content-length")) > limit) return tooLarge()
  try {
    const body = await readBoundedJsonResponse(new Response(request.body), limit, 5000)
    return normalizeProviderRequest(kind, body, grant)
  } catch (error) {
    return error instanceof Error && error.message.includes("size limit") ? tooLarge() : invalid("Send a complete JSON object.")
  }
}

async function submit(request: Request, env: Env, grant: ProviderGrant, kind: ProviderKind) {
  const key = request.headers.get("idempotency-key") ?? crypto.randomUUID()
  if (!/^[!-~]{1,128}$/.test(key)) return invalid("Use 1 to 128 visible ASCII characters for Idempotency-Key.")
  const input = await parse(request, kind, grant)
  if (input instanceof Response) return input
  const [scoped, digest] = await Promise.all([sha256Hex(JSON.stringify([grant.hash, kind, key])), sha256Hex(JSON.stringify(input))])
  const id = (kind === "chat" ? "chatcmpl-" : "resp_") + scoped
  const record: ProviderRecord = {
    id, kind, alias: grant.alias, created: Math.floor(Date.now() / 1000), status: "queued",
    background: input.background, store: input.store, includeUsage: input.includeUsage,
  }
  const result = await command(env, id, { grant, action: "submit", submission: { digest, record, input } })
  return result instanceof Response ? result : waitForResult(env, grant, result, { input, signal: request.signal, keyed: request.headers.has("idempotency-key"), deadline: Date.now() + 120_000 })
}

async function empty(request: Request) {
  if (!request.body) return true
  const value = await readBoundedJsonResponse(new Response(request.body), 128, 5000).catch(() => null)
  return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0
}

async function retained(request: Request, env: Env, grant: ProviderGrant, path: string) {
  const parts = /^\/v1\/responses\/(resp_[a-f0-9]{64})(\/cancel)?$/.exec(path)
  if (!parts?.[1] || request.method !== (parts[2] ? "POST" : "GET")) return missing()
  if (!await empty(request)) return invalid("No arguments expected.")
  const result = await command(env, parts[1], { grant, action: parts[2] ? "cancel" : "get" })
  return result instanceof Response ? result : deliver(env, grant, result, false)
}

/** Separate ingress: sessions, API/MCP bearer tokens and provider credentials never substitute for channel keys. */
export async function providerChannel(request: Request, env: Env, url: URL) {
  try {
    const limited = await enforceRateLimit(env.API_RATE_LIMIT, request, "provider")
    if (limited) return providerError(429, "rate_limit_exceeded", "Too many provider requests.")
    const grant = await authenticateProvider(env, request)
    if (grant instanceof Response) return grant
    if (url.search) return invalid("Query parameters are unsupported.")
    const operation = request.method + " " + url.pathname
    if (operation.startsWith("GET /v1/models")) return models(grant, url.pathname)
    if (operation === "POST /v1/chat/completions") return await submit(request, env, grant, "chat")
    if (operation === "POST /v1/responses") return await submit(request, env, grant, "responses")
    return await retained(request, env, grant, url.pathname)
  } catch {
    return providerError(503, "service_unavailable", "The provider channel is temporarily unavailable.")
  }
}
