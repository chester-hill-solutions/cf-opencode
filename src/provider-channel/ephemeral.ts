import { z } from "zod"
import { constantTimeEqual, sha256Hex } from "../control-auth"
import type { Env } from "../env"
import { readBoundedJsonResponse } from "../http-json"
import { authenticateProvider, checkGrant, modelCredential, type ProviderGrant } from "./keys"
import { infer, reserveModel, settleModel } from "./model"
import { normalizeProviderRequest, serializeProviderReply } from "./protocol"
import { channelModel, providerError } from "./types"

const approvedEndpoint = "https://api.openai.com/v1/chat/completions"
const day = 86_400_000
const invalid = () => providerError(400, "invalid_request", "Expected synchronous text chat, store=false and a dated attempt ID.")
const denied = () => providerError(403, "profile_unavailable", "This execution profile is unavailable.")
const uncertain = () => providerError(503, "usage_unknown", "Usage could not be confirmed. Do not repeat this request.")

// A trusted, continuously revocable host decision. Never accept this from a client.
// No production review issuer or ingress is registered.
type Review = () => Promise<unknown>
const coverage = z.strictObject({
  schemaVersion: z.literal(1), tenantID: z.string(), agentID: z.string(), keyID: z.string().uuid(),
  credentialSHA256: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.number().int(),
  endpoint: z.literal(approvedEndpoint),
  model: z.literal("gpt-6-luna"), profile: z.literal("text-only"),
  upstream: z.literal("qualified"), platform: z.literal("qualified"),
})
const input = z.strictObject({
  model: z.string(), store: z.literal(false), stream: z.literal(false).optional(),
  messages: z.array(z.strictObject({
    role: z.enum(["system", "developer", "user", "assistant"]), content: z.string(),
  })),
  max_completion_tokens: z.number().optional(),
})

async function qualified(env: Env, grant: ProviderGrant, review: Review) {
  const parsed = coverage.safeParse(await review())
  if (!parsed.success || parsed.data.model !== channelModel) return
  const { tenantID, agentID, keyID, credentialSHA256, expiresAt } = parsed.data
  if (tenantID !== grant.agent.tenantID || agentID !== grant.agent.agentID || keyID !== grant.id) return
  const secret = await modelCredential(env, grant.agent)
  if (!secret || !constantTimeEqual(credentialSHA256, await sha256Hex(secret.key))) return
  const remaining = expiresAt - Date.now()
  return remaining > 0 && remaining <= day ? { revision: secret.revision, expiresAt } : undefined
}

async function readInput(request: Request, grant: ProviderGrant) {
  const value = await readBoundedJsonResponse(new Response(request.body), 65536, 5000).catch(() => null)
  const parsed = input.safeParse(value)
  if (!parsed.success) return
  const normalized = normalizeProviderRequest("chat", parsed.data, grant)
  return normalized instanceof Response ? undefined : normalized.upstream
}

function attemptDay(request: Request) {
  const key = request.headers.get("idempotency-key") ?? ""
  const pieces = key.split(".")
  const today = Math.floor(Date.now() / day)
  if (pieces.length !== 2 || pieces[0] !== new Date(today * day).toISOString().slice(0, 10)) return
  if (!z.uuidv4().safeParse(pieces[1]).success) return
  return { key: key.toLowerCase(), today }
}

type Run = {
  env: Env; grant: ProviderGrant; review: Review; signal: AbortSignal
  revision: number; upstream: Record<string, unknown>
}

async function authorized(run: Run) {
  const { env, grant, review, signal } = run
  const fresh = await qualified(env, grant, review)
  if (fresh?.revision !== run.revision) return false
  if (await checkGrant(env, grant, undefined, { credentialRevision: run.revision }) instanceof Response) return false
  return !signal.aborted && fresh.expiresAt > Date.now()
}

async function execute(run: Run) {
  const { env, grant, revision, upstream } = run
  const id = crypto.randomUUID()
  const hold = await reserveModel(env, grant.agent, id)
  if (typeof hold === "number") return hold === 429
    ? providerError(429, "insufficient_quota", "Daily budget exceeded.")
    : providerError(503, "budget_unavailable", "Budget unavailable.")
  const beforeSend = async (endpoint: string) => endpoint === approvedEndpoint && authorized(run)
  const target = { ...grant.agent, revision, beforeSend }
  // Once dispatched, account even if the client has gone away or access changed.
  const outcome = await infer(env, target, id, upstream)
  if (outcome.outcome === "unknown") return uncertain()
  await settleModel(env, grant.agent, hold, outcome.outcome === "reported" ? outcome.charge : undefined)
  if (outcome.outcome !== "reported" || !await authorized(run)) return denied()
  if (outcome.result.toolCalls || outcome.result.finishReason === "tool_calls") return denied()
  return serializeProviderReply({
    kind: "chat", id: "chatcmpl-" + id, created: Math.floor(Date.now() / 1000), alias: grant.alias,
    status: "completed", store: false, background: false, result: outcome.result,
  }, false)
}

async function submit(request: Request, env: Env, grant: ProviderGrant, review: Review) {
  const attempt = attemptDay(request)
  if (!attempt || request.signal.aborted) return invalid()
  const acceptedReview = await qualified(env, grant, review)
  if (!acceptedReview) return denied()
  const { revision } = acceptedReview
  const upstream = await readInput(request, grant)
  if (!upstream || request.signal.aborted) return invalid()
  // No content digest. A duplicate always conflicts, regardless of its body.
  const admission = await sha256Hex(JSON.stringify(["ephemeral-v1", grant.hash, attempt.key]))
  const accepted = await checkGrant(env, grant, admission, { onceOn: attempt.today, credentialRevision: revision })
  if (accepted instanceof Response) return accepted
  return execute({ env, grant, review, signal: request.signal, revision, upstream })
}

/** Private qualification surface. The ordinary /v1 API always uses durable jobs. */
export async function ephemeralChat(request: Request, env: Env, review?: Review): Promise<Response> {
  try {
    if (!review) return denied()
    const url = new URL(request.url)
    if (url.href !== url.origin + "/v1/ephemeral/chat/completions" || request.method !== "POST") return invalid()
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) return invalid()
    const grant = await authenticateProvider(env, request)
    if (grant instanceof Response) return grant
    if (grant.mode !== "model") return denied()
    return await submit(request, env, grant, review)
  } catch {
    return uncertain()
  }
}
