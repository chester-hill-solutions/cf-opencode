import { automationSource, AUTOMATION_PAGE_SIZE, forgetEmptyLegacySources } from "./automation-index"
import { agentAutomationsBackend as backend } from "./blood/api-agent-automations"
import type { Env } from "./env"
import { agentKeyPrefix, type AgentRef } from "./tenancy"
import { conversationStub, settingsDo } from "./worker-routes"
import type { AutomationStatus } from "./workspace-automation"

function response(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "cache-control": backend.agentAutomationsContract().cacheControl } })
}

export interface AgentAutomations {
  items: { conversation: string; status: AutomationStatus }[]
  nextCursor: string | null
  unavailable: string[]
  legacyDiscoveryLimited: true
}

async function summary(env: Env, conversation: string) {
  const result = await conversationStub(env, conversation).fetch("https://conversation/workspace/automation/index", {
    signal: AbortSignal.timeout(backend.agentAutomationsContract().timeout),
  })
  if (!result.ok) throw new Error(backend.agentAutomationsContract().readFailure)
  const status = await result.json<AutomationStatus | null>()
  if (!backend.agentAutomationsSchedule(status)) throw new Error(backend.agentAutomationsContract().invalidSchedule)
  return status
}

/** Every page, including retries, goes through activeBrowserAgent. Validate all
 * keys before any fanout. A failed read is not proof of an empty schedule. */
export async function agentAutomations(env: Env, url: URL, agent: AgentRef) {
  const query = new URLSearchParams({ agentPrefix: agentKeyPrefix(agent) })
  const cursors = url.searchParams.getAll("cursor")
  const [cursor] = cursors
  if (!backend.agentAutomationsCursor(cursors.length, cursor !== undefined && automationSource(cursor, agent))) {
    const { invalidCursor, cursorStatus } = backend.agentAutomationsContract()
    return response({ error: invalidCursor }, cursorStatus)
  }
  if (cursor !== undefined) query.set("cursor", cursor)
  return readSources(env, query, agent)
}

async function readSources(env: Env, query: URLSearchParams, agent: AgentRef) {
  const registry = await settingsDo(env, "/automation-sources?" + query)
  if (!registry.ok) throw new Error(backend.agentAutomationsContract().registryUnavailable)
  const { sources, nextCursor, provisional } = await registry.json<{ sources: string[]; nextCursor: string | null; provisional: string[] }>()
  if (!backend.agentAutomationsSize(sources, AUTOMATION_PAGE_SIZE) ||
    !backend.agentAutomationsRegistry(sources.every(key => automationSource(key, agent)), nextCursor,
      nextCursor !== null && automationSource(nextCursor, agent), sources.at(-1))) {
    throw new Error(backend.agentAutomationsContract().invalidRegistry)
  }
  return summaries(env, sources, nextCursor, provisional)
}

async function summaries(env: Env, sources: string[], nextCursor: string | null, provisional: string[]) {
  const empty: string[] = []
  const page: AgentAutomations = {
    items: [], nextCursor, unavailable: [],
    legacyDiscoveryLimited: backend.agentAutomationsContract().legacyDiscoveryLimited,
  }
  const settled = await Promise.allSettled(sources.map(key => summary(env, key)))
  sources.forEach((key, index) => {
    const result = settled[index]
    const status = result?.status === "fulfilled" ? result.value : undefined
    const action = backend.agentAutomationsRow(status !== undefined, status === null, status === null && provisional.includes(key))
    if (action === "unavailable") page.unavailable.push(key)
    else if (action === "item" && status) page.items.push({ conversation: key, status })
    else if (action === "forget") empty.push(key)
  })
  await forgetEmptyLegacySources(env, empty).catch(() => undefined)
  return response(page)
}
