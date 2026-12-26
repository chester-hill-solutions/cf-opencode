import { channelRoutes as policy } from "../blood/api-channel-routes"
import type { Env } from "../env"
import { sha256Hex } from "../control-auth"
import { readBoundedJsonResponse } from "../http-json"
import { enforceRateLimit } from "../rate-limit"
import { authenticateProvider, checkGrant, type ProviderGrant } from "./keys"
import { jobPath, jobPrefix, type Command } from "./jobs"
import { normalizeProviderRequest, serializeProviderReply } from "./protocol"
import { providerError, type ProviderInput, type ProviderKind, type ProviderRecord } from "./types"

const noStore = { "cache-control": "no-store" }
const { errors, methods, limit, emptyLimit, bodyMs, pollMs, waitMs, maxKey, prefix } = policy.defaults
const refusal = (name: keyof typeof errors) => providerError(...errors[name])
export const providerPath = /^\/v1(?:\/|$)/

export function providerIngressError(url: URL, response: Response) {
  if (!providerPath.test(url.pathname)) return response
  const failure = policy.ingress(response.status)
  if (failure === "tooLarge") return refusal(failure)
  return refusal(policy.ingress(response.status) === "timeout" ? "timeout" : "body")
}

function models(grant: ProviderGrant, path: string) {
  const model = { id: grant.alias, object: "model", created: Math.floor(grant.createdAt / 1000), owned_by: "aboiteau" }
  if (path === "/v1/models") return Response.json({ object: "list", data: [model] }, { headers: noStore })
  return path === "/v1/models/" + grant.alias ? Response.json(model, { headers: noStore }) : refusal("missing")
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

function deliveryFailure(record: ProviderRecord) {
  const budget = record.error?.code === "budget_exceeded"
  const quota = policy.delivery(budget, budget && record.background, false)
  if (quota) return quota
  return policy.delivery(false, false, record.kind === "chat" && record.error?.code === "requires_action")
}

async function deliver(env: Env, grant: ProviderGrant, record: ProviderRecord, stream: boolean) {
  const current = await checkGrant(env, grant)
  if (current instanceof Response) return current
  const failure = deliveryFailure(record)
  if (failure) return providerError(...failure, (record.error as NonNullable<ProviderRecord["error"]>).message)
  return serializeProviderReply(record, stream)
}

async function waitForResult(env: Env, grant: ProviderGrant, value: ProviderRecord,
  wait: { input: ProviderInput; signal: AbortSignal; deadline: number; keyed: boolean }): Promise<Response> {
  if (wait.input.background || !policy.pending(value.status)) return deliver(env, grant, value, wait.input.stream)
  if (wait.signal.aborted || Date.now() >= wait.deadline) return refusal(wait.keyed ? "retry" : "duplicate")
  await new Promise(resolve => setTimeout(resolve, pollMs))
  const updated = await command(env, value.id, { grant, action: "poll" })
  return updated instanceof Response ? updated : waitForResult(env, grant, updated, wait)
}

async function parse(request: Request, kind: ProviderKind, grant: ProviderGrant) {
  if (!policy.jsonMedia(request.headers.get("content-type") ?? "")) return refusal("media")
  if (Number(request.headers.get("content-length")) > limit) return refusal("tooLarge")
  try {
    const body = await readBoundedJsonResponse(new Response(request.body), limit, bodyMs)
    return normalizeProviderRequest(kind, body, grant)
  } catch (error) {
    return error instanceof Error && error.message.includes("size limit") ? refusal("tooLarge") : refusal("json")
  }
}

async function submit(request: Request, env: Env, grant: ProviderGrant, kind: ProviderKind) {
  const key = request.headers.get("idempotency-key") ?? crypto.randomUUID()
  if (key.length > maxKey || !/^[!-~]+$/.test(key)) return refusal("key")
  const input = await parse(request, kind, grant)
  if (input instanceof Response) return input
  const [scoped, digest] = await Promise.all([sha256Hex(JSON.stringify([grant.hash, kind, key])), sha256Hex(JSON.stringify(input))])
  const id = prefix[kind] + scoped
  const record: ProviderRecord = {
    id, kind, alias: grant.alias, created: Math.floor(Date.now() / 1000), status: "queued",
    background: input.background, store: input.store, includeUsage: input.includeUsage,
  }
  const result = await command(env, id, { grant, action: "submit", submission: { digest, record, input } })
  return result instanceof Response ? result : waitForResult(env, grant, result, { input, signal: request.signal, keyed: request.headers.has("idempotency-key"), deadline: Date.now() + waitMs })
}

async function empty(request: Request) {
  if (!request.body) return true
  const value = await readBoundedJsonResponse(new Response(request.body), emptyLimit, bodyMs).catch(() => null)
  return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0
}

async function retained(request: Request, env: Env, grant: ProviderGrant, path: string) {
  const action = policy.retained(path)
  if (!action || request.method !== methods[action]) return refusal("missing")
  if (!await empty(request)) return refusal("arguments")
  const result = await command(env, path.slice("/v1/responses/".length, action === "cancel" ? -"/cancel".length : undefined), { grant, action })
  return result instanceof Response ? result : deliver(env, grant, result, false)
}

/** Separate ingress: sessions, API/MCP bearer tokens and provider credentials never substitute for channel keys. */
export async function providerChannel(request: Request, env: Env, url: URL) {
  try {
    const limited = await enforceRateLimit(env.API_RATE_LIMIT, request, "provider")
    if (limited) return refusal("limit")
    const grant = await authenticateProvider(env, request)
    if (grant instanceof Response) return grant
    if (url.search) return refusal("query")
    const route = policy.route(request.method + " " + url.pathname)
    if (route === "models") return models(grant, url.pathname)
    if (route !== "retained") return await submit(request, env, grant, route)
    return await retained(request, env, grant, url.pathname)
  } catch {
    return refusal("unavailable")
  }
}
