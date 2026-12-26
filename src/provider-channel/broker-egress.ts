import { WorkerEntrypoint } from "cloudflare:workers"
import type { Env } from "../env"
import { authorizeProviderRequest } from "../provider-egress"
import { brokerAccess } from "./broker"
import { infer, reserveModel, settleModel, type ModelHold } from "./model"
import { normalizeProviderRequest, serializeProviderReply } from "./protocol"
import { channelModel, type ProviderInput } from "./types"
import { providerBroker } from "../blood/api-provider-broker"

const plan = providerBroker.egress
const denied = (status = providerBroker.denied) => new Response(null, { status })
type Access = Awaited<ReturnType<typeof brokerAccess>>

type Step = Response | void

// Responses (including native refusals) terminate the sequence immediately.
async function execute<K extends string>(
  effects: K[], handlers: Record<K, () => Step | Promise<Step>>, index = 0,
): Promise<Response> {
  const effect = effects[index]
  if (!effect) return denied()
  const step = handlers[effect]()
  const response = step instanceof Promise ? await step : step
  return response || execute(effects, handlers, index + 1)
}

export async function brokerRequest(env: Env, key: string, request: Request) {
  let proof: Access
  let body: Record<string, unknown>
  let input: ProviderInput
  let access: Access
  let id: string
  let hold: ModelHold
  try {
    return await execute(plan.request, {
      probe: async () => { proof = await brokerAccess(env, key) },
      authorize: async () => {
        const authorized = await authorizeProviderRequest(request, proof.scope)
        if (authorized instanceof Response) return authorized
        body = authorized
        return undefined
      },
      normalize: () => {
        const normalized = normalizeProviderRequest(plan.kind, body, { mode: plan.mode, alias: channelModel })
        if (normalized instanceof Response) return normalized
        input = normalized
        return undefined
      },
      requireUpstream: () => input.upstream ? undefined : denied(),
      consume: async () => { access = await brokerAccess(env, key, true) },
      uuid: () => { id = crypto.randomUUID() },
      reserve: async () => {
        const reservation = await reserveModel(env, access.agent, id)
        if (typeof reservation === "number") return denied(providerBroker.refusal(reservation))
        hold = reservation
        return undefined
      },
      infer: async () => {
        const { agent, revision } = access
        const upstream = input.upstream
        if (!upstream) return denied()
        const outcome = await infer(env, { ...agent, revision }, id, upstream)
        return execute(plan[outcome.outcome], {
          release: () => settleModel(env, agent, hold),
          fail: () => denied(plan.failure),
          charge: () => outcome.outcome === "reported" ? settleModel(env, agent, hold, outcome.charge) : denied(),
          serialize: () => outcome.outcome === "reported" ? serializeProviderReply({
            kind: plan.kind, id: plan.prefix + id, alias: channelModel, created: Math.floor(Date.now() / 1000),
            status: plan.status, store: plan.store, background: plan.background, includeUsage: plan.includeUsage, result: outcome.result,
          }, input.stream) : denied(),
        })
      },
    })
  } catch { return denied() }
}

/** No public route. The native intercept supplies the trusted conversation
 * identity, independent of every byte controlled by the repository. */
export class BrokerEgress extends WorkerEntrypoint<Env, { key: string }> {
  override fetch(request: Request) {
    return brokerRequest(this.env, this.ctx.props.key, request)
  }
}
