import { z } from "zod"
import { backend } from "../blood/backend"
import type { Env } from "../env"
import type { AgentRef } from "../tenancy"
import { readBoundedJsonResponse } from "../http-json"
import { createProviderProxyGrant, PROVIDER_PROXY_HOST, PROVIDER_PROXY_PATH, proxyProviderRequest } from "../provider-egress"
import { agentSettingsName } from "../vault"
import { openAIKey } from "./keys"
import { channelModel as MODEL, type ProviderResult } from "./types"

const identifier = /^[A-Za-z0-9_-]+$/
const tokens = z.number()
const completion = z.object({
  choices: z.array(z.object({
    finish_reason: z.enum(["stop", "length", "tool_calls", "content_filter"]),
    message: z.object({
      role: z.string(), content: z.string().nullable(),
      tool_calls: z.array(z.object({
        id: z.string(), type: z.string(),
        function: z.object({ name: z.string(), arguments: z.string() }),
      })).optional(),
    }),
  })),
  usage: z.object({
    prompt_tokens: tokens, completion_tokens: tokens, total_tokens: tokens,
    prompt_tokens_details: z.object({ cached_tokens: tokens.optional(), cache_write_tokens: tokens.optional() }).nullish(),
  }),
})

export type Charge = { input: number; output: number; costUSD: number }
type Result = { outcome: "reported"; result: ProviderResult; charge: Charge } | { outcome: "unknown" | "rejected" }

// Project only the fields we can return. Never serialize provider text, tool
// arguments, identifiers or credentials into the Wasm scratch region.
function decode(value: unknown, secret: string): Result {
  const parsed = completion.safeParse(value)
  if (!parsed.success || !parsed.data.choices[0]) return { outcome: "unknown" }
  const { choices, usage } = parsed.data
  const { finish_reason, message } = parsed.data.choices[0]
  const { prompt_tokens: input, completion_tokens: output, total_tokens } = usage
  const costUSD = backend.channelModelCost(input, output, total_tokens,
    usage.prompt_tokens_details?.cached_tokens ?? 0, usage.prompt_tokens_details?.cache_write_tokens ?? 0)
  const tools = message.tool_calls ?? []
  const result: ProviderResult = {
    content: message.content, finishReason: finish_reason,
    toolCalls: message.tool_calls?.map(({ id, function: fn }) => ({ id, type: "function", function: fn })),
    usage: { prompt_tokens: input, completion_tokens: output, total_tokens },
  }
  const outcome = backend.channelModelPlan({
    stage: "completion", choices: choices.length, assistant: message.role === "assistant", ok: costUSD >= 0,
    tools: message.tool_calls !== undefined, count: tools.length, functions: tools.every(tool => tool.type === "function"),
    identifiers: tools.every(tool => identifier.test(tool.id) && identifier.test(tool.function.name)),
    longestID: Math.max(0, ...tools.map(tool => tool.id.length)),
    longestName: Math.max(0, ...tools.map(tool => tool.function.name.length)),
    secretMatch: JSON.stringify(result).includes(JSON.stringify(secret).slice(1, -1)),
  })
  if (outcome === "unknown") return { outcome }
  return { outcome, result, charge: { costUSD, input, output } }
}

/** Exactly one fixed-destination request, never a container or a global credential. */
export async function infer(env: Env, agent: AgentRef & { revision?: number; beforeSend?: () => Promise<boolean> }, id: string, input: Record<string, unknown>): Promise<Result> {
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
      // A host may require a last authority check after the Vault read and hold.
      const ok = !agent.beforeSend || !!await agent.beforeSend().catch(() => false)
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

export const modelReservationUSD = backend.channelModelReservation()
export type ModelHold = { date: string; reservationID: string; conversationID: string }

function ledger(env: Env, agent: AgentRef, path: string, data: object) {
  return env.SETTINGS.getByName(agentSettingsName(agent)).fetch("https://settings/usage" + path,
    { method: "POST", body: JSON.stringify(data) })
}

export async function reserveModel(env: Env, agent: AgentRef, execution: string): Promise<ModelHold | number> {
  const owner = { conversationID: "provider-" + execution, reservationID: execution }
  // Reserve above the long-context maximum of 1.05M cache writes + 4096 output.
  const res = await ledger(env, agent, "/reserve", { ...owner, costUSD: modelReservationUSD })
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
