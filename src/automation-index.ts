import { KEY_PATTERN } from "./conversation-key"
import { agentKeyPrefix, parseConversationKey, type AgentRef } from "./tenancy"
import { settingsDo } from "./worker-routes"
import type { Env } from "./env"

// Persist identifiers only. A conversation remains authoritative for its schedule.
// Pin before saving so a failed index write cannot leave a new schedule invisible.
const pinned = "automation-source:"
const recent = "conversation:"
const legacy = "automation-legacy-source:"
const indexStarted = "automation-index-started"
export const AUTOMATION_PAGE_SIZE = 12

export function automationSource(key: string, agent?: AgentRef): boolean {
  if (typeof key !== "string") return false
  const owner = agent ?? parseConversationKey(key)
  if (!owner || !KEY_PATTERN.test(key)) return false
  const prefix = agentKeyPrefix(owner)
  return key.startsWith(prefix) && key.length > prefix.length
}

export async function pinAutomationSource(env: Pick<Env, "SETTINGS">, key?: string) {
  if (!key || !automationSource(key)) return
  const saved = await settingsDo(env, "/automation-sources", { key })
  if (!saved.ok) throw new Error("Automation index unavailable")
}

/** A negative read may only forget provisional entries. A racing save writes
 * to the separate pinned namespace before it commits. */
export async function forgetEmptyLegacySources(env: Pick<Env, "SETTINGS">, empty: string[]) {
  if (empty.length) await settingsDo(env, "/automation-sources", { empty }, "DELETE")
}

async function keys(storage: DurableObjectStorage, namespace: string, prefix: string, cursor: string | null) {
  const page = await storage.list({ prefix: namespace + prefix, limit: AUTOMATION_PAGE_SIZE + 1,
    ...(cursor && { startAfter: namespace + cursor }) })
  return Array.from(page.keys(), key => key.slice(namespace.length))
}

/** Runs on the global Settings queue. Scan recent legacy rows and pinned sources
 * in a single stable key order, without fetching schedules inside the queue. */
export async function automationSources(storage: DurableObjectStorage, request: Request, url: URL) {
  if (request.method === "DELETE") {
    const { empty } = await request.json<{ empty: string[] }>()
    await storage.delete(empty.map(key => legacy + key))
    return new Response(null, { status: 204 })
  }
  if (request.method === "POST") {
    const { key } = await request.json<{ key: string }>()
    if (!automationSource(key)) return new Response(null, { status: 400 })
    await storage.put(pinned + key, true)
    return new Response(null, { status: 204 })
  }
  const prefix = url.searchParams.get("agentPrefix")
  if (request.method !== "GET" || !prefix) return new Response(null, { status: 400 })
  const cursor = url.searchParams.get("cursor")
  const started = await storage.get(indexStarted)
  const [current, candidates] = await Promise.all([
    keys(storage, pinned, prefix, cursor), keys(storage, started ? legacy : recent, prefix, cursor),
  ])
  const unique = [...new Set([...current, ...candidates])].sort()
  const sources = unique.slice(0, AUTOMATION_PAGE_SIZE)
  const provisional = started ? candidates.filter(key => sources.includes(key)) : []
  return Response.json({ sources, provisional, nextCursor: unique.length > sources.length ? sources.at(-1) : null })
}

/** Archive the remaining pre-index registry exactly once, before any of its
 * keys can expire. Each batch is retryable. Later ordinary conversations
 * still expire after the usual window and never join the permanent index. */
async function preserveLegacy(storage: DurableObjectStorage, rows: string[]): Promise<void> {
  const first = rows.slice(0, 100).map(id => id.slice(recent.length)).filter(key => automationSource(key))
  if (first.length) await storage.put(Object.fromEntries(first.map(key => [legacy + key, true])))
  if (rows.length > 100) return preserveLegacy(storage, rows.slice(100))
  await storage.put(indexStarted, true)
}

async function removeExpired(storage: DurableObjectStorage, ids: string[]): Promise<number> {
  if (!ids.length) return 0
  const count = await storage.delete(ids.slice(0, 100))
  return count + await removeExpired(storage, ids.slice(100))
}

export async function pruneRecentConversations(storage: DurableObjectStorage, cutoff: number) {
  const [started, registry] = await Promise.all([
    storage.get(indexStarted), storage.list<{ lastSeenAt?: number }>({ prefix: recent }),
  ])
  if (!started) await preserveLegacy(storage, [...registry.keys()])
  return removeExpired(storage, [...registry].filter(([, value]) => (value.lastSeenAt ?? 0) < cutoff).map(([key]) => key))
}
