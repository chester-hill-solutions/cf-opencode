import { channelModelBackend as backend } from "../blood/api-channel-model"
import type { HarnessSettings } from "../settings"
import { exceedsObjectiveBudget } from "../objective-authority"
import type { Env } from "../env"
import type { AgentRef } from "../tenancy"
import { readBoundedJsonResponse } from "../http-json"
import { createProviderProxyGrant, PROVIDER_PROXY_HOST, PROVIDER_PROXY_PATH, proxyProviderRequest } from "../provider-egress"
import { agentSettingsName } from "../vault"
import { channelChargeBoundUSD, channelCostUSD, channelHoldPricing, channelTokenLimit, outputTokenLimit } from "./pricing"
import { reservationUSDForBound } from "../spend-catalog"
import { openAIKey } from "./keys"
import { channelModel as MODEL, type ProviderResult, type Charge, type ModelHold } from "./types"
export type { Charge, ModelHold }

type Result = { outcome: "reported"; result: ProviderResult; charge: Charge } | { outcome: "unknown" | "rejected" }

// Project only the fields we can return. Never serialize provider text, tool
// arguments, identifiers or credentials into the Wasm scratch region.
function decode(value: unknown, secret: string): Result {
  const parsed = backend.channelModelProjection(value)
  if (!parsed) return { outcome: "unknown" }
  const { result, facts, input, output, total, cached, written } = parsed
  const valid = total <= channelTokenLimit && output <= outputTokenLimit &&
    backend.channelModelCost(input, output, total, cached, written) >= 0
  const outcome = backend.channelModelPlan({
    stage: "completion", ...facts, ok: valid,
    secretMatch: JSON.stringify(result).includes(JSON.stringify(secret).slice(1, -1)),
  })
  if (outcome === "unknown") return { outcome }
  const costUSD = channelCostUSD(input, output, cached, written)
  return { outcome, result, charge: { costUSD, input, output } }
}

/** Exactly one fixed-destination request, never a container or a global credential. */
export async function infer(env: Env, agent: AgentRef & { revision?: number; beforeSend?: (endpoint: string) => Promise<boolean> }, id: string, input: Record<string, unknown>): Promise<Result> {
  const signal = AbortSignal.timeout(60_000)
  const key = await openAIKey(env, agent, agent.revision)
  if (backend.channelModelPlan({ stage: "key", key: !!key, aborted: signal.aborted }) === "rejected" || !key) return { outcome: "rejected" }
  const { scope, token } = await createProviderProxyGrant(id, MODEL)
  const request = new Request("http://" + PROVIDER_PROXY_HOST + PROVIDER_PROXY_PATH, {
    method: "POST", signal, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ ...input, model: MODEL, stream: false, store: false }),
  })
  let status = 0
  const response = await proxyProviderRequest(request, scope, {
    credential: async () => key,
    fetch: async outbound => {
      // Recheck at the egress boundary too: an unresolved liability may appear
      // after the hold was acquired but before this provider request is sent.
      if (!await budgetCheckedSettings(env, agent).catch(() => undefined)) {
        status = 403
        return new Response(null, { status: 403 })
      }
      // A host may require a last authority check after the Vault read and hold.
      const ok = !agent.beforeSend || !!await agent.beforeSend(outbound.url).catch(() => false)
      if (backend.channelModelPlan({ stage: "authority", ok }) === "deny") {
        status = 403
        return new Response(null, { status: 403 })
      }
      const reply = await fetch(outbound)
      status = reply.status
      return reply
    },
  })
  const outcome = backend.channelModelPlan({ stage: "response", ok: response.ok, status })
  if (outcome !== "decode") {
    void response.body?.cancel().catch(() => {})
    return { outcome }
  }
  return decode(await readBoundedJsonResponse(response, 65_536, 5000).catch(() => null), key)
}

export const modelReservationUSD = reservationUSDForBound(channelChargeBoundUSD())

function ledger(env: Env, agent: AgentRef, path: string, data: object) {
  return env.SETTINGS.getByName(agentSettingsName(agent)).fetch("https://settings/usage" + path,
    { method: "POST", body: JSON.stringify(data) })
}

export function modelReservation(reservationID: string) {
  return { conversationID: "provider-" + reservationID, reservationID }
}

function validUsage(usage: { date: string; admittedUSD: number; historicalUsageUnreconciled: boolean }, ceiling: number) {
  return usage.historicalUsageUnreconciled === false && usage.date === new Date().toISOString().slice(0, 10) &&
    Number.isFinite(ceiling) && ceiling > 0 && usage.admittedUSD >= 0 && !exceedsObjectiveBudget(usage.admittedUSD, ceiling)
}

export async function budgetCheckedSettings(env: Env, actor: AgentRef) {
  const service = env.SETTINGS.getByName(agentSettingsName(actor))
  const config = await service.fetch("https://settings/get")
  if (!config.ok) return undefined
  const settings = await config.json<HarnessSettings>()
  // Zero means unlimited for the direct channel. Repository dispatch requires a positive ceiling.
  if (settings.dailyBudgetUSD === 0) return settings
  const today = await service.fetch("https://settings/usage/today")
  if (!today.ok) return undefined
  const usage = await today.json<Parameters<typeof validUsage>[0]>()
  return validUsage(usage, settings.dailyBudgetUSD) ? settings : undefined
}

export async function reserveModel(env: Env, agent: AgentRef, execution: string): Promise<ModelHold | number> {
  // A released hold with an acknowledged-unknown receipt is still an unresolved
  // spend liability. Do not treat its missing actual USD as free ceiling headroom.
  if (!await budgetCheckedSettings(env, agent).catch(() => undefined)) return 503
  const owner = modelReservation(execution)
  // Reserve at the catalog-derived worst-case bound, pinning its price version.
  const res = await ledger(env, agent, "/reserve", {
    ...owner, costUSD: modelReservationUSD, pricing: channelHoldPricing("broker-call"),
  })
  if (backend.channelModelPlan({ stage: "reserve", ok: res.ok }) === "status") return res.status
  const row = await res.json<{ ok: boolean; date: string; reservationID: string }>()
  const action = backend.channelModelPlan({ stage: "reservation", ok: !!row.ok, matches: row.reservationID === execution, dated: !!row.date })
  if (action !== "held") throw new Error(action)
  return { ...owner, date: row.date }
}

export async function settleModel(env: Env, agent: AgentRef, hold: ModelHold, charge?: Charge) {
  if (backend.channelModelPlan({ stage: "settle", charged: !!charge }) === "usage") {
    const { conversationID, reservationID, date } = hold
    const usage = await ledger(env, agent, "", { conversationID, date, ...charge, sourceID: reservationID, sessionID: reservationID })
    const next = backend.channelModelPlan({ stage: "usage", ok: usage.ok && !!(await usage.json<{ ok: boolean }>()).ok })
    if (next !== "release") throw new Error(next)
  }
  const release = await ledger(env, agent, "/release", hold)
  const action = backend.channelModelPlan({ stage: "release", ok: release.ok && !!(await release.json<{ ok: boolean }>()).ok })
  if (action !== "done") throw new Error(action)
}
