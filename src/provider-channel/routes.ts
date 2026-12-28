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
const { errors, limit, emptyLimit, bodyMs, pollMs, waitMs, prefix } = policy.defaults
const refusal = (name: keyof typeof errors) => providerError(...errors[name])
export const providerPath = new RegExp(policy.defaults.pathPattern)

export function providerIngressError(url: URL, response: Response) {
  if (!providerPath.test(url.pathname)) return response
  return refusal(policy.ingressFailure(response))
}

function models(grant: ProviderGrant, path: string) {
  const model = { id: grant.alias, object: policy.defaults.modelObject, created: Math.floor(grant.createdAt / 1000), owned_by: policy.defaults.owner }
  const route = policy.modelRoute(path, grant)
  if (route === "list") return Response.json({ object: policy.defaults.listObject, data: [model] }, { headers: noStore })
  return route === "model" ? Response.json(model, { headers: noStore }) : refusal("missing")
}

async function command(env: Env, id: string, body: Command): Promise<ProviderRecord | Response> {
  const response = await env.SETTINGS.getByName(jobPrefix + id).fetch("https://settings" + jobPath, {
    method: "POST", body: JSON.stringify(body),
  })
  if (!response.ok) return response
  const record = await response.json<ProviderRecord>()
  if (record.id !== id || record.alias !== body.grant.alias) throw new Error(policy.defaults.scopeError)
  return record
}

function deliveryFailure(record: ProviderRecord) {
  const budget = record.error?.code === policy.defaults.budgetCode
  const quota = policy.delivery(budget, budget && record.background, false)
  if (quota) return quota
  return policy.delivery(false, false, record.kind === "chat" && record.error?.code === policy.defaults.actionCode)
}

async function deliver(env: Env, grant: ProviderGrant, record: ProviderRecord, stream: boolean) {
  const current = await checkGrant(env, grant)
  if (current instanceof Response) return current
  const failure = deliveryFailure(record)
  if (failure) return providerError(...failure, (record.error as NonNullable<ProviderRecord["error"]>).message)
  return serializeProviderReply(record, stream)
}

type PollWait = { signal: AbortSignal; deadline: number; polled?: boolean }

export async function waitForProviderPoll(wait: PollWait) {
  const remaining = wait.deadline - Date.now()
  if (wait.signal.aborted || remaining <= 0) return false
  // Check once early for a fast completion, then keep the one-second cadence.
  const delay = Math.min(remaining, wait.polled ? pollMs : 100)
  await new Promise(resolve => setTimeout(resolve, delay))
  return !wait.signal.aborted && Date.now() < wait.deadline
}

async function waitForResult(env: Env, grant: ProviderGrant, value: ProviderRecord,
  wait: PollWait & { input: ProviderInput; keyed: boolean }): Promise<Response> {
  const action = policy.waitAction(value, wait)
  if (action === "deliver") return deliver(env, grant, value, wait.input.stream)
  if (action !== "poll") return refusal(action)
  if (!await waitForProviderPoll(wait)) return refusal(wait.keyed ? "retry" : "duplicate")
  const updated = await command(env, value.id, { grant, action: "poll" })
  return updated instanceof Response ? updated : waitForResult(env, grant, updated, { ...wait, polled: true })
}

async function parse(request: Request, kind: ProviderKind, grant: ProviderGrant) {
  const failure = policy.parseGate(request)
  if (failure) return refusal(failure)
  try {
    const body = await readBoundedJsonResponse(new Response(request.body), limit, bodyMs)
    return normalizeProviderRequest(kind, body, grant)
  } catch (error) {
    return refusal(policy.parseError(error))
  }
}

async function submit(request: Request, env: Env, grant: ProviderGrant, kind: ProviderKind) {
  const key = request.headers.get("idempotency-key") ?? crypto.randomUUID()
  if (!policy.validKey(key)) return refusal("key")
  const input = await parse(request, kind, grant)
  if (input instanceof Response) return input
  const [scoped, digest] = await Promise.all([sha256Hex(JSON.stringify([grant.hash, kind, key])), sha256Hex(JSON.stringify(input))])
  const id = prefix[kind] + scoped
  const record: ProviderRecord = {
    id, kind, alias: grant.alias, created: Math.floor(Date.now() / 1000), status: policy.defaults.initialStatus,
    background: input.background, store: input.store, includeUsage: input.includeUsage,
  }
  const result = await command(env, id, { grant, action: "submit", submission: { digest, record, input } })
  return result instanceof Response ? result : waitForResult(env, grant, result, { input, signal: request.signal, keyed: request.headers.has("idempotency-key"), deadline: Date.now() + waitMs })
}

async function empty(request: Request) {
  if (!request.body) return true
  const value = await readBoundedJsonResponse(new Response(request.body), emptyLimit, bodyMs).catch(() => null)
  return policy.emptyArguments(value)
}

async function retained(request: Request, env: Env, grant: ProviderGrant, path: string) {
  const action = policy.retainedRequest(path, request)
  if (!action) return refusal("missing")
  if (!await empty(request)) return refusal("arguments")
  const result = await command(env, policy.retainedId(path, action), { grant, action })
  return result instanceof Response ? result : deliver(env, grant, result, false)
}

/** Separate ingress: sessions, API/MCP bearer tokens and provider credentials never substitute for channel keys. */
export async function providerChannel(request: Request, env: Env, url: URL) {
  try {
    const limited = await enforceRateLimit(env.API_RATE_LIMIT, request, "provider")
    if (limited?.status === 503) return refusal("unavailable")
    const rateFailure = policy.requestGate(!!limited, false)
    if (rateFailure) return refusal(rateFailure)
    const grant = await authenticateProvider(env, request)
    if (grant instanceof Response) return grant
    const queryFailure = policy.requestGate(false, !!url.search)
    if (queryFailure) return refusal(queryFailure)
    const route = policy.route(request.method + " " + url.pathname)
    if (route === "models") return models(grant, url.pathname)
    if (route !== "retained") return await submit(request, env, grant, route)
    return await retained(request, env, grant, url.pathname)
  } catch {
    return refusal("unavailable")
  }
}
