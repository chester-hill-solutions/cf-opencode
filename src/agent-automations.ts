import { automationSource, AUTOMATION_PAGE_SIZE, forgetEmptyLegacySources } from "./automation-index"
import type { Env } from "./env"
import { agentKeyPrefix, type AgentRef } from "./tenancy"
import { conversationStub, settingsDo } from "./worker-routes"
import type { AutomationStatus } from "./workspace-automation"

function response(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "cache-control": "private, no-store" } })
}

export interface AgentAutomations {
  items: { conversation: string; status: AutomationStatus }[]
  nextCursor: string | null
  unavailable: string[]
  legacyDiscoveryLimited: true
}

async function summary(env: Env, conversation: string) {
  const result = await conversationStub(env, conversation).fetch("https://conversation/workspace/automation/index", {
    signal: AbortSignal.timeout(8000),
  })
  if (!result.ok) throw new Error("Could not read schedule")
  const status = await result.json<AutomationStatus | null>()
  if (status === null) return null
  if (!status.rule || !Array.isArray(status.runs)) throw new Error("Invalid schedule")
  return { conversation, status }
}

/** Every page, including retries, goes through activeBrowserAgent. Validate all
 * keys before any fanout. A failed read is not proof of an empty schedule. */
export async function agentAutomations(env: Env, url: URL, agent: AgentRef) {
  const query = new URLSearchParams({ agentPrefix: agentKeyPrefix(agent) })
  const [cursor, extra] = url.searchParams.getAll("cursor")
  if (cursor !== undefined) {
    if (extra !== undefined || !automationSource(cursor, agent)) return response({ error: "Invalid cursor." }, 400)
    query.set("cursor", cursor)
  }
  return readSources(env, query, agent)
}

async function readSources(env: Env, query: URLSearchParams, agent: AgentRef) {
  const registry = await settingsDo(env, "/automation-sources?" + query)
  if (!registry.ok) throw new Error("Automation registry unavailable")
  const { sources, nextCursor, provisional } = await registry.json<{ sources: string[]; nextCursor: string | null; provisional: string[] }>()
  if (!Array.isArray(sources) || sources.length > AUTOMATION_PAGE_SIZE || sources.some(key => !automationSource(key, agent)) ||
    (nextCursor !== null && (!automationSource(nextCursor, agent) || nextCursor !== sources.at(-1)))) {
    throw new Error("Invalid automation registry")
  }
  return summaries(env, sources, nextCursor, provisional)
}

async function summaries(env: Env, sources: string[], nextCursor: string | null, provisional: string[]) {
  const empty: string[] = []
  const page: AgentAutomations = { items: [], nextCursor, unavailable: [], legacyDiscoveryLimited: true }
  const settled = await Promise.allSettled(sources.map(key => summary(env, key)))
  sources.forEach((key, index) => {
    const result = settled[index]
    if (result?.status !== "fulfilled") page.unavailable.push(key)
    else if (result.value) page.items.push(result.value)
    else if (provisional.includes(key)) empty.push(key)
  })
  await forgetEmptyLegacySources(env, empty).catch(() => undefined)
  return response(page)
}
