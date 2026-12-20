import { WorkerEntrypoint } from "cloudflare:workers"
import type { Env } from "../env"
import { authorizeProviderRequest } from "../provider-egress"
import { brokerAccess } from "./broker"
import { infer as inferProvider, reserveModel, settleModel } from "./model"
import { normalizeProviderRequest, serializeProviderReply } from "./protocol"
import { channelModel, type ProviderInput } from "./types"
import { runScopedProviderCall, type ScopedProviderCall } from "./scoped-provider-call"

const denied = (status = 403) => new Response(null, { status })

type BrokerAccess = Awaited<ReturnType<typeof brokerAccess>>

async function dispatch(env: Env, key: string, input: ProviderInput, initial: BrokerAccess) {
  const upstream = input.upstream
  if (!upstream) return denied()
  const id = crypto.randomUUID()
  const authorize = async (scope: ScopedProviderCall, phase: "consume" | "recheck") => {
    const current = await brokerAccess(env, scope.conversationID, phase)
    return current.scope.tokenSHA256 === initial.scope.tokenSHA256 && current.revision === scope.revision &&
      current.agent.tenantID === scope.principal.tenantID && current.agent.agentID === scope.principal.agentID
  }
  const attempt = await runScopedProviderCall({
    scope: { conversationID: key, principal: initial.agent,
      audience: "provider", model: channelModel, operationID: id, revision: initial.revision },
    admit: scope => authorize(scope, "consume"),
    async reserve(scope) {
      const hold = await reserveModel(env, scope.principal, scope.operationID)
      return typeof hold === "number" ? { kind: "refused", status: hold === 429 ? 429 : 503 } : { kind: "reserved", hold }
    },
    beforeSend: scope => authorize(scope, "recheck"),
    infer(scope, beforeSend) {
      return inferProvider(env, { ...scope.principal, revision: scope.revision, beforeSend }, scope.operationID, upstream)
    },
    async settle(scope, hold, sourceID, charge) {
      if (hold.reservationID !== sourceID || hold.reservationID !== scope.operationID) throw new Error("Provider usage attribution mismatch")
      await settleModel(env, scope.principal, hold, charge)
    },
  })
  if (attempt.outcome === "unknown") return denied(502) // retain uncertain hold
  if (attempt.outcome !== "reported") return denied(attempt.outcome === "refused" ? attempt.status : 502)
  return serializeProviderReply({
    kind: "chat", id: "chatcmpl-" + id, alias: channelModel, created: Math.floor(Date.now() / 1000),
    status: "completed", store: false, background: false, includeUsage: true, result: attempt.result,
  }, input.stream)
}

export async function brokerRequest(env: Env, key: string, request: Request) {
  try {
    const access = await brokerAccess(env, key)
    const body = await authorizeProviderRequest(request, access.scope)
    if (body instanceof Response) return body
    const input = normalizeProviderRequest("chat", body, { mode: "model", alias: channelModel })
    if (input instanceof Response) return input
    return await dispatch(env, key, input, access)
  } catch { return denied() }
}

/** No public route. The native intercept supplies the trusted conversation
 * identity, independent of every byte controlled by the repository. */
export class BrokerEgress extends WorkerEntrypoint<Env, { key: string }> {
  override fetch(request: Request) {
    return brokerRequest(this.env, this.ctx.props.key, request)
  }
}
