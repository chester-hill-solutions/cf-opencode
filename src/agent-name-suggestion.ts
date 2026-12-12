import { z } from "zod"
import { AgentProviderStore } from "./agent-provider-store"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import { normalizeAgentName } from "./agent-name"
import { createProviderProxyGrant, PROVIDER_PROXY_HOST, PROVIDER_PROXY_PATH, proxyProviderRequest } from "./provider-egress"
import { conversationKey, type AgentRef } from "./tenancy"
import { agentSettingsName, settingsAgent } from "./vault"

const quotaPath = "/agent-name-quota"
const model = "gpt-4o-mini"
const prompt = "Suggest one short, distinctive name for a coding assistant. Reply only with one or two words, using letters and spaces."
const quotaKey = "agent-name-suggestions"
const dailyLimit = 10

/** Private Settings route. Charge attempts before dispatch, including an uncertain provider outcome. */
export async function agentNameQuota(request: Request, ctx: DurableObjectState): Promise<Response> {
  if (!settingsAgent(ctx.id.name)) return new Response(null, { status: 403 })
  if (request.method !== "POST") return new Response(null, { status: 405 })
  const day = Math.floor(Date.now() / 86_400_000)
  const allowed = await ctx.storage.transaction(async tx => {
    const saved = await tx.get<{ day: number; count: number }>(quotaKey)
    const count = saved && saved.day >= day ? saved.count : 0
    if (!Number.isSafeInteger(count) || count < 0 || count >= dailyLimit) return false
    await tx.put(quotaKey, { day, count: count + 1 })
    return true
  })
  return new Response(null, { status: allowed ? 204 : 429 })
}

async function credential(env: Env, agent: AgentRef) {
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const store = new AgentProviderStore(settings, agent, env.VAULT_MASTER_KEY)
  const snapshot = await store.load()
  if (!snapshot.managed.includes("openai")) return undefined
  const entry = snapshot.credentials.find(item => item.integrationID === "openai" && item.active)
  const value = entry?.value
  return value?.type === "key" && /^[!-~]{1,4096}$/.test(value.key) ? value.key : undefined
}

export async function suggestionAvailable(env: Env, agent: AgentRef) {
  // Manual names must keep working during a key rotation or provider store outage.
  return Boolean(await credential(env, agent).catch(() => undefined))
}

const completion = z.object({ choices: z.tuple([z.object({
  finish_reason: z.literal("stop"), message: z.object({ content: z.string() }),
})]) })

function parseSuggestion(value: unknown, key: string) {
  const result = completion.safeParse(value)
  if (!result.success) return
  const name = normalizeAgentName(result.data.choices[0].message.content)
  if (name && !name.includes(key) && /^\p{L}[\p{L}\p{M}]*(?: \p{L}[\p{L}\p{M}]*)?$/u.test(name)) return name
  return undefined
}

const headers = { "cache-control": "private, no-store" }
const unavailable = () => Response.json({ error: "Name suggestions are unavailable. Enter a name manually." }, { status: 503, headers })

/** No conversation, repository, existing name, or user input enters the provider payload. */
export async function suggestAgentName(env: Env, agent: AgentRef): Promise<Response> {
  const key = await credential(env, agent).catch(() => undefined)
  if (!key) return unavailable()
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const quota = await settings.fetch("https://settings" + quotaPath, { method: "POST" })
  if (quota.status === 429) return Response.json({ error: "Daily suggestion limit reached." }, { status: 429, headers })
  if (quota.status !== 204) return unavailable()
  const { token, scope } = await createProviderProxyGrant(conversationKey(agent, "/name-suggestion"), model)
  const input = new Request("http://" + PROVIDER_PROXY_HOST + PROVIDER_PROXY_PATH, {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ model, max_completion_tokens: 16, stream: false, messages: [{ role: "user", content: prompt }] }),
    signal: AbortSignal.timeout(12_000),
  })
  const response = await proxyProviderRequest(input, scope, {
    credential: async () => key,
    fetch: outbound => fetch(outbound),
  })
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    return unavailable()
  }
  const body = await readBoundedJsonResponse(response, 16_384, 5000).catch(() => null)
  const name = parseSuggestion(body, key)
  return name ? Response.json({ name }, { headers }) : unavailable()
}
