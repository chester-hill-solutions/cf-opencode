import type { HarnessSettings } from "../settings"
import { exceedsObjectiveBudget } from "../objective-authority"
import { z } from "zod"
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

const tokens = z.number().int().nonnegative().max(channelTokenLimit)
const completion = z.object({
  choices: z.tuple([z.object({
    finish_reason: z.enum(["stop", "length", "tool_calls", "content_filter"]),
    message: z.object({
      role: z.literal("assistant"), content: z.string().nullable(),
      tool_calls: z.array(z.object({
        id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), type: z.literal("function"),
        function: z.object({ name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), arguments: z.string() }),
      })).min(1).max(128).optional(),
    }),
  })]),
  usage: z.object({
    prompt_tokens: tokens, completion_tokens: tokens.max(outputTokenLimit), total_tokens: tokens,
    prompt_tokens_details: z.object({ cached_tokens: tokens.optional(), cache_write_tokens: tokens.optional() }).nullish(),
  }),
})

type Result = { outcome: "reported"; result: ProviderResult; charge: Charge } | { outcome: "unknown" | "rejected" }

function decode(value: unknown, secret: string): Result {
  const parsed = completion.safeParse(value)
  if (!parsed.success) return { outcome: "unknown" }
  const { choices: [{ finish_reason, message }], usage } = parsed.data
  const { prompt_tokens: input, completion_tokens: output, total_tokens } = usage
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0
  const written = usage.prompt_tokens_details?.cache_write_tokens ?? 0
  if (cached + written > input || total_tokens !== input + output) return { outcome: "unknown" }
  const costUSD = channelCostUSD(input, output, cached, written)
  const result: ProviderResult = {
    content: message.content, finishReason: finish_reason, toolCalls: message.tool_calls,
    usage: { prompt_tokens: input, completion_tokens: output, total_tokens },
  }
  if (JSON.stringify(result).includes(JSON.stringify(secret).slice(1, -1))) return { outcome: "unknown" }
  return { outcome: "reported", result, charge: { costUSD, input, output } }
}

/** Exactly one fixed-destination request, never a container or a global credential. */
export async function infer(env: Env, agent: AgentRef & { revision?: number; beforeSend?: (endpoint: string) => Promise<boolean> }, id: string, input: Record<string, unknown>): Promise<Result> {
  const signal = AbortSignal.timeout(60_000)
  const key = await openAIKey(env, agent, agent.revision)
  if (!key || signal.aborted) return { outcome: "rejected" }
  const { scope, token } = await createProviderProxyGrant(id, MODEL)
  const request = new Request("http://" + PROVIDER_PROXY_HOST + PROVIDER_PROXY_PATH, {
    method: "POST", signal, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ ...input, model: MODEL, stream: false, store: false }),
  })
  let rejected = false
  const response = await proxyProviderRequest(request, scope, {
    credential: async () => key,
    fetch: async outbound => {
      // Recheck at the egress boundary too: an unresolved liability may appear
      // after the hold was acquired but before this provider request is sent.
      if (!await budgetCheckedSettings(env, agent).catch(() => undefined)) {
        rejected = true
        return new Response(null, { status: 403 })
      }
      // A host may require a last authority check after the Vault read and hold.
      if (agent.beforeSend && !await agent.beforeSend(outbound.url).catch(() => false)) {
        rejected = true
        return new Response(null, { status: 403 })
      }
      const reply = await fetch(outbound)
      rejected = [400, 401, 403, 404, 422, 429].includes(reply.status)
      return reply
    },
  })
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    return { outcome: rejected ? "rejected" : "unknown" }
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
  if (!res.ok) return res.status
  const row = await res.json<{ ok: boolean; date: string; reservationID: string }>()
  if (!row.ok || row.reservationID !== execution || !row.date) throw new Error("Reservation unavailable")
  return { ...owner, date: row.date }
}

export async function settleModel(env: Env, agent: AgentRef, hold: ModelHold, charge?: Charge) {
  if (charge) {
    const { conversationID, reservationID, date } = hold
    const usage = await ledger(env, agent, "", { conversationID, date, ...charge, sourceID: reservationID, sessionID: reservationID })
    if (!usage.ok || !(await usage.json<{ ok: boolean }>()).ok) throw new Error("Usage write unavailable")
  }
  const release = await ledger(env, agent, "/release", hold)
  if (!release.ok || !(await release.json<{ ok: boolean }>()).ok) throw new Error("Release unavailable")
}
