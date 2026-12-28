import { automationsBackend as backend } from "./blood/api-automations"
import type { AgentRef } from "./tenancy"
import { settingsDo } from "./worker-routes"
import type { Env } from "./env"

// Persist identifiers only. A conversation remains authoritative for its schedule.
// Pin before saving so a failed index write cannot leave a new schedule invisible.
const index = backend.automationIndexConfig()
export const AUTOMATION_PAGE_SIZE = index.page

export function automationSource(key: string, agent?: AgentRef): boolean {
  return backend.automationSource(key, agent)
}

export async function pinAutomationSource(env: Pick<Env, "SETTINGS">, key?: string) {
  if (!key || !automationSource(key)) return
  const saved = await settingsDo(env, index.path, { key })
  if (!saved.ok) throw new Error(index.error)
}

/** A negative read may only forget provisional entries. A racing save writes
 * to the separate pinned namespace before it commits. */
export async function forgetEmptyLegacySources(env: Pick<Env, "SETTINGS">, empty: string[]) {
  if (empty.length) await settingsDo(env, index.path, { empty }, "DELETE")
}

async function keys(storage: DurableObjectStorage, namespace: string, prefix: string, cursor: string | null) {
  const page = await storage.list({ prefix: namespace + prefix, limit: AUTOMATION_PAGE_SIZE + 1,
    ...(cursor && { startAfter: namespace + cursor }) })
  return Array.from(page.keys(), key => key.slice(namespace.length))
}

/** Runs on the global Settings queue. Scan recent legacy rows and pinned sources
 * in a single stable key order, without fetching schedules inside the queue. */
export async function automationSources(storage: DurableObjectStorage, request: Request, url: URL) {
  const prefix = url.searchParams.get("agentPrefix")
  const route = backend.automationIndexRoute(request.method, prefix)
  if (route === "delete") {
    const { empty } = await request.json<{ empty: string[] }>()
    await storage.delete(empty.map(key => index.legacy + key))
    return new Response(null, { status: index.saved })
  }
  if (route === "pin") {
    const { key } = await request.json<{ key: string }>()
    if (!automationSource(key)) return new Response(null, { status: index.invalid })
    await storage.put(index.pinned + key, true)
    return new Response(null, { status: index.saved })
  }
  if (route === "invalid" || prefix === null) return new Response(null, { status: index.invalid })
  const cursor = url.searchParams.get("cursor")
  const started = Boolean(await storage.get(index.started))
  const [current, candidates] = await Promise.all([
    keys(storage, index.pinned, prefix, cursor),
    keys(storage, backend.automationIndexScan(started).namespace, prefix, cursor),
  ])
  return Response.json(backend.automationIndexPage(current, candidates, started))
}

/** Archive the remaining pre-index registry exactly once, before any of its
 * keys can expire. Each batch is retryable. Later ordinary conversations
 * still expire after the usual window and never join the permanent index. */
async function preserveLegacy(storage: DurableObjectStorage, rows: string[]): Promise<void> {
  const keys = rows.slice(0, index.batch).map(id => id.slice(index.recent.length))
  const first = backend.automationIndexPreserve(keys)
  if (first.length) await storage.put(Object.fromEntries(first.map(id => [id, true])))
  if (rows.length > index.batch) return preserveLegacy(storage, rows.slice(index.batch))
  await storage.put(index.started, true)
}

async function removeExpired(storage: DurableObjectStorage, ids: string[]): Promise<number> {
  if (!ids.length) return 0
  const count = await storage.delete(ids.slice(0, index.batch))
  return count + await removeExpired(storage, ids.slice(index.batch))
}

export async function pruneRecentConversations(storage: DurableObjectStorage, cutoff: number) {
  const [started, registry] = await Promise.all([
    storage.get(index.started), storage.list<{ lastSeenAt?: number }>({ prefix: index.recent }),
  ])
  if (backend.automationIndexScan(Boolean(started)).archive) await preserveLegacy(storage, [...registry.keys()])
  const expired = [...registry].filter(([, value]) => backend.automationIndexExpired(value.lastSeenAt ?? 0, cutoff))
  return removeExpired(storage, expired.map(([key]) => key))
}
