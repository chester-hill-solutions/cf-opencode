import { Outcome, Reservation, Submission, SuggestMethod, suggestion, type SuggestError } from "./blood/api-agent-name-suggestion"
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

async function credential(env: Env, agent: AgentRef) {
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const store = new AgentProviderStore(settings, agent, env.VAULT_MASTER_KEY)
  const snapshot = await store.load()
  const managed = snapshot.managed.includes("openai")
  const active = managed ? snapshot.credentials.filter(item => item.integrationID === "openai" && item.active) : []
  if (!suggestion.credential(managed, active.length)) return
  const value = active[0]?.value
  if (value?.type === "key" && /^[!-~]{1,4096}$/.test(value.key)) return { key: value.key, revision: snapshot.revision }
  return undefined
}

export async function suggestionAvailable(env: Env, agent: AgentRef) {
  // Manual names must keep working during a key rotation or provider store outage.
  return Boolean(await credential(env, agent).catch(() => undefined))
}

function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" && !Array.isArray(value) ? Reflect.get(value, key) : undefined
}

function parseSuggestion(value: unknown, key: string) {
  const choices = field(value, "choices")
  const list = Array.isArray(choices) ? choices : []
  const choice: unknown = list[0]
  const content = field(field(choice, "message"), "content")
  if (!suggestion.completion(list.length, field(choice, "finish_reason") === "stop", typeof content === "string")) return
  // Keys contain no whitespace. Check before sharing even an echoed key with the normalizer.
  if (typeof content !== "string" || content.normalize("NFC").includes(key)) return
  const name = normalizeAgentName(content)
  if (!name) return
  const classes = name.replace(/\p{L}/gu, "L").replace(/\p{M}/gu, "M")
  return suggestion.words(classes, name.includes(key)) ? name : undefined
}

const headers = { "cache-control": "private, no-store" }
function failure(status: SuggestError) {
  return Response.json({ error: suggestion.error(status) }, { status, headers })
}
const quotaURL = "https://settings/agent-name-quota"

async function catalog(env: Env, agent: AgentRef) {
  const current = await credential(env, agent).catch(() => undefined)
  if (!current) return { models: [] }
  const refs: string[] = await liveAgentModels(env, agent, current.revision).catch(() => [])
  return { current, models: namingModels.filter(item => refs.includes("openai/" + item.id)) }
}

function submission(method: SuggestMethod, body: object) {
  // PUT goes directly through the policy parser, even for a null runtime input.
  const plan = suggestion.submission(method, method !== SuggestMethod.Put && !Object.keys(body).length)
  if (plan === Submission.Policy) return policySchema.safeParse(body)
  return requestSchema.safeParse(plan === Submission.Default ? original : body)
}

function quotaResult(operation: SuggestMethod, plan: Reservation, quota: Response, current: boolean) {
  const ok = quota.ok
  return suggestion.result(operation, ok, ok || plan === Reservation.Read ? 0 : quota.status, current)
}

export async function nameSuggestions(env: Env, agent: AgentRef, method: string, body: object) {
  const operation = suggestion.method(method)
  const parsed = submission(operation, body)
  if (!parsed.success) return failure(400)
  const { current, models } = await catalog(env, agent)
  const settings = env.SETTINGS.getByName(agentSettingsName(agent))
  const { model } = parsed.data
  const plan = suggestion.quota(operation, !!current, models.some(item => item.id === model))
  if (plan === Reservation.Unavailable) return failure(plan)
  const approval = new Headers()
  if (plan === Reservation.Approved && current) {
    approval.set(liveModelHeader, model)
    approval.set(providerRevisionHeader, String(current.revision))
  }
  const quota = plan === Reservation.Read
    ? await settings.fetch(quotaURL)
    : await settings.fetch(quotaURL, { method, headers: approval, body: JSON.stringify(parsed.data) })
  const result = quotaResult(operation, plan, quota, !!current)
  if (result === Outcome.Policy) return Response.json({ ...await quota.json<Policy>(), models }, { headers })
  if (result !== Outcome.Infer) return failure(result)
  if (!current) return failure(503)
  return inferName(agent, model, current.key)
}

/** No conversation, repository, existing name, or user input enters the provider payload. */
async function inferName(agent: AgentRef, model: string, key: string) {
  const { token, scope } = await createProviderProxyGrant(conversationKey(agent, "/name-suggestion"), model)
  const input = new Request("http://" + PROVIDER_PROXY_HOST + PROVIDER_PROXY_PATH, {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: suggestion.payload(model),
    signal: AbortSignal.timeout(12_000),
  })
  const response = await proxyProviderRequest(input, scope, {
    credential: async () => key,
    fetch: outbound => fetch(outbound),
  })
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    return failure(503)
  }
  const body = await readBoundedJsonResponse(response, 16_384, 5000).catch(() => null)
  const name = parseSuggestion(body, key)
  return name ? Response.json({ name }, { headers }) : failure(503)
}
