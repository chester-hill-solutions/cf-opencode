import { WorkerEntrypoint } from "cloudflare:workers"
import type { Env } from "../env"
import { authorizeProviderRequest } from "../provider-egress"
import { brokerAccess } from "./broker"
import { infer, reserveModel, settleModel } from "./model"
import { normalizeProviderRequest, serializeProviderReply } from "./protocol"
import { channelModel, type ProviderInput } from "./types"

const denied = (status = 403) => new Response(null, { status })

async function dispatch(env: Env, key: string, input: ProviderInput, tokenHash: string) {
  if (!input.upstream) return denied()
  const { agent, revision, scope } = await brokerAccess(env, key, "consume")
  if (scope.tokenSHA256 !== tokenHash) return denied()
  const beforeSend = async () => {
    const current = await brokerAccess(env, key, "recheck")
    return current.scope.tokenSHA256 === tokenHash && current.revision === revision
  }
  const id = crypto.randomUUID()
  // Custom model pricing is unavailable inside OpenCode. Reserve and meter
  // each request here even when another process uses the scoped credential.
  const hold = await reserveModel(env, agent, id)
  if (typeof hold === "number") return denied(hold === 429 ? 429 : 503)
  const outcome = await infer(env, { ...agent, revision, beforeSend }, id, input.upstream)
  if (outcome.outcome === "unknown") return denied(502) // retain uncertain hold
  if (outcome.outcome !== "reported") {
    await settleModel(env, agent, hold)
    return denied(502)
  }
  await settleModel(env, agent, hold, outcome.charge)
  return serializeProviderReply({
    kind: "chat", id: "chatcmpl-" + id, alias: channelModel, created: Math.floor(Date.now() / 1000),
    status: "completed", store: false, background: false, includeUsage: true, result: outcome.result,
  }, input.stream)
}

export async function brokerRequest(env: Env, key: string, request: Request) {
  try {
    const { scope } = await brokerAccess(env, key)
    const body = await authorizeProviderRequest(request, scope)
    if (body instanceof Response) return body
    const input = normalizeProviderRequest("chat", body, { mode: "model", alias: channelModel })
    if (input instanceof Response) return input
    return await dispatch(env, key, input, scope.tokenSHA256)
  } catch { return denied() }
}

/** No public route. The native intercept supplies the trusted conversation
 * identity, independent of every byte controlled by the repository. */
export class BrokerEgress extends WorkerEntrypoint<Env, { key: string }> {
  override fetch(request: Request) {
    return brokerRequest(this.env, this.ctx.props.key, request)
  }
}
