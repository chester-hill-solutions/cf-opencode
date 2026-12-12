import { z } from "zod"
import { AgentProviderStore } from "./agent-provider-store"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import { normalizeAgentName } from "./agent-name"
import { createProviderProxyGrant, PROVIDER_PROXY_HOST, PROVIDER_PROXY_PATH, proxyProviderRequest } from "./provider-egress"
import { conversationKey, type AgentRef } from "./tenancy"
import { agentSettingsName } from "./vault"
import { liveAgentModels, liveModelHeader, providerRevisionHeader } from "./agent-provider-route"
import { namingModels, original, policySchema, requestSchema, type Policy } from "./agent-name-quota"
export { agentNameQuota } from "./agent-name-quota"

const quotaPath = "/agent-name-quota"
const prompt = "Suggest one short, distinctive name for a coding assistant. Reply only with one or two words, using letters and spaces."

async function credential(env: Env, agent: AgentRef) {
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const store = new AgentProviderStore(settings, agent, env.VAULT_MASTER_KEY)
  const snapshot = await store.load()
  if (!snapshot.managed.includes("openai")) return undefined
  const active = snapshot.credentials.filter(item => item.integrationID === "openai" && item.active)
  const value = active.length === 1 ? active[0]?.value : undefined
  return value?.type === "key" && /^[!-~]{1,4096}$/.test(value.key) ? { key: value.key, revision: snapshot.revision } : undefined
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

const quotaURL = "https://settings" + quotaPath
const stale = () => Response.json({ error: "Suggestion settings changed. Reload before trying again." }, { status: 409, headers })

async function catalog(env: Env, agent: AgentRef) {
  const current = await credential(env, agent).catch(() => undefined)
  if (!current) return { models: [] }
  const refs: string[] = await liveAgentModels(env, agent, current.revision).catch(() => [])
  return { current, models: namingModels.filter(item => refs.includes("openai/" + item.id)) }
}

function submission(method: string, body: object) {
  if (method === "PUT") return policySchema.safeParse(body)
  return requestSchema.safeParse(Object.keys(body).length ? body : original)
}

function quotaFailure(quota: Response) {
  if (quota.status === 429) return Response.json({ error: "Daily suggestion limit reached." }, { status: 429, headers })
  return quota.status === 409 ? stale() : unavailable()
}

export async function nameSuggestions(env: Env, agent: AgentRef, method: string, body: object) {
  const parsed = submission(method, body)
  if (!parsed.success) return Response.json({ error: "Check the model and daily limit." }, { status: 400, headers })
  const { current, models } = await catalog(env, agent)
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  if (method === "GET") {
    const result = await settings.fetch(quotaURL)
    if (!result.ok) return unavailable()
    return Response.json({ ...await result.json<Policy>(), models }, { headers })
  }
  const { model } = parsed.data
  const approval = new Headers()
  if (current && models.some(item => item.id === model)) {
    approval.set(liveModelHeader, model)
    approval.set(providerRevisionHeader, String(current.revision))
  } else if (method === "POST") return unavailable()
  const quota = await settings.fetch(quotaURL, { method, headers: approval, body: JSON.stringify(parsed.data) })
  if (!quota.ok) return quotaFailure(quota)
  if (method === "PUT") return Response.json({ ...await quota.json<Policy>(), models }, { headers })
  if (!current) return unavailable()
  return inferName(agent, model, current.key)
}

/** No conversation, repository, existing name, or user input enters the provider payload. */
async function inferName(agent: AgentRef, model: string, key: string) {
  const { token, scope } = await createProviderProxyGrant(conversationKey(agent, "/name-suggestion"), model)
  const input = new Request("http://" + PROVIDER_PROXY_HOST + PROVIDER_PROXY_PATH, {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ model, max_completion_tokens: 16, stream: false, ...(model === "gpt-6-luna" && { reasoning_effort: "none" }), messages: [{ role: "user", content: prompt }] }),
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
