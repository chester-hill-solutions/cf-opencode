/** Settings DO adapter for the tenant/account quota authority (no local lease store). */

import type { Env } from "./env"
import { settingsAgent } from "./vault"
import {
  acquireQuotaLease,
  quotaLeaseResponse,
  quotaReleaseResponse,
  quotaRenewResponse,
  quotaUnavailableResponse,
  releaseQuotaLease,
  renewQuotaLease,
  sweepExpiredQuotaLeases,
} from "./tenancy-quota"
import {
  asQuotaDatabase,
  syncQuotaUsageDaily,
} from "./tenancy-quota-integration"
import { getAgentLeaseSnapshot, getQuotaLeaseOverview } from "./tenancy-quota-leases"

const LEGACY_LEASE_PREFIX = "lease:"

type LeaseStorage = {
  list<T>(options: { prefix: string }): Promise<Map<string, T>>
  delete(key: string): Promise<boolean>
}

export function settingsQuotaDatabase(env: Pick<Env, "TENANCY">) {
  return asQuotaDatabase(env.TENANCY)
}

export function settingsMutatesUsage(pathname: string, method: string): boolean {
  return method === "POST" && (pathname === "/usage" || pathname === "/usage/cutover" ||
    pathname === "/usage/cancel" || pathname === "/usage/reconciliation")
}

export async function mirrorSettingsQuotaUsage(input: {
  env: Pick<Env, "TENANCY">
  settingsName: string | undefined
  basis: { date: string; actualUSD: number; blockers: string[] }
  receipts: Iterable<{ kind?: string }>
  overlapCount: number
}): Promise<void> {
  const { env, settingsName, basis, receipts, overlapCount } = input
  const agent = settingsAgent(settingsName)
  const db = settingsQuotaDatabase(env)
  if (!agent || !db) return
  const unknownReceipts = [...receipts].filter(receipt => receipt.kind === "acknowledged_unknown").length
  const unknownSourceIDs = [
    ...(basis.blockers.length ? ["usage_blockers"] : []),
    ...(unknownReceipts > 0 ? ["acknowledged_unknown"] : []),
    ...(overlapCount > 0 ? ["operator_overlap"] : []),
  ]
  await syncQuotaUsageDaily(db, {
    tenantID: agent.tenantID,
    agentID: agent.agentID,
    day: basis.date,
    actualUSD: basis.actualUSD,
    unknown: unknownSourceIDs.length > 0,
    unknownSourceIDs,
  })
}

async function legacyLeaseCutover(storage: LeaseStorage): Promise<Response | undefined> {
  const entries = await storage.list<number>({ prefix: LEGACY_LEASE_PREFIX })
  if (entries.size === 0) return undefined
  const now = Date.now()
  let retryAt: number | undefined
  const expired: string[] = []
  for (const [key, expiresAt] of entries) {
    if (typeof expiresAt === "number" && expiresAt > now) retryAt = retryAt === undefined ? expiresAt : Math.min(retryAt, expiresAt)
    else expired.push(key)
  }
  await Promise.all(expired.map(key => storage.delete(key)))
  if (retryAt === undefined) return undefined
  return Response.json({
    ok: false, code: "lease_cutover_pending",
    error: "legacy container leases are still active; drain or wait for expiry before quota cutover",
    retryAt,
  }, { status: 503, headers: { "Retry-After": String(Math.max(1, Math.ceil((retryAt - now) / 1000))) } })
}

async function readLeaseBody(request: Request): Promise<{ id: string; ttlMs?: number } | Response> {
  let body: Record<string, unknown>
  try {
    const parsed: unknown = await request.json()
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid")
    body = parsed as Record<string, unknown>
  } catch {
    return Response.json({ ok: false, code: "invalid_request", error: "a JSON object is required" }, { status: 400 })
  }
  if (typeof body.id !== "string" || !body.id) {
    return Response.json({ ok: false, code: "invalid_request", error: "id is required" }, { status: 400 })
  }
  return { id: body.id, ...(typeof body.ttlMs === "number" ? { ttlMs: body.ttlMs } : {}) }
}

async function agentLeaseSnapshotResponse(
  db: NonNullable<ReturnType<typeof settingsQuotaDatabase>>,
  agent: { tenantID: string; agentID: string },
  now: number,
): Promise<Response> {
  await sweepExpiredQuotaLeases(db, { now }).catch(() => undefined)
  const snapshot = await getAgentLeaseSnapshot(db, agent, { now })
  if (snapshot.kind !== "ok") return quotaUnavailableResponse()
  return Response.json({ cap: snapshot.snapshot.cap, active: snapshot.snapshot.active, counts: snapshot.snapshot.activeCount })
}

async function agentLeaseRoute(input: {
  request: Request
  url: URL
  db: NonNullable<ReturnType<typeof settingsQuotaDatabase>>
  agent: { tenantID: string; agentID: string }
}): Promise<Response> {
  const { request, url, db, agent } = input
  const now = Date.now()
  if (url.pathname === "/leases" && request.method === "GET") return agentLeaseSnapshotResponse(db, agent, now)
  const body = await readLeaseBody(request)
  if (body instanceof Response) return body
  const identity = { tenantID: agent.tenantID, agentID: agent.agentID, leaseID: body.id }
  if (url.pathname === "/leases/acquire" && request.method === "POST") {
    await sweepExpiredQuotaLeases(db, { now }).catch(() => undefined)
    return quotaLeaseResponse(await acquireQuotaLease(db, { ...identity, ttlMs: body.ttlMs }, { now }), { now })
  }
  if (url.pathname === "/leases/release" && request.method === "POST") {
    return quotaReleaseResponse(await releaseQuotaLease(db, identity, { now }))
  }
  if (url.pathname === "/leases/renew" && request.method === "POST") {
    return quotaRenewResponse(await renewQuotaLease(db, { ...identity, ttlMs: body.ttlMs }, { now }), { now })
  }
  return Response.json({ ok: false, code: "invalid_request", error: "unknown lease route" }, { status: 404 })
}

export async function settingsQuotaLeaseRoute(input: {
  request: Request
  url: URL
  env: Pick<Env, "TENANCY">
  settingsName: string | undefined
  storage: LeaseStorage
}): Promise<Response> {
  const { request, url, env, settingsName, storage } = input
  const db = settingsQuotaDatabase(env)
  if (!db) return quotaUnavailableResponse()
  const agent = settingsAgent(settingsName)
  if (!agent) {
    if (url.pathname !== "/leases" || request.method !== "GET") return quotaUnavailableResponse()
    const overview = await getQuotaLeaseOverview(db)
    return overview.kind === "ok"
      ? Response.json({ cap: overview.overview.cap, active: overview.overview.active })
      : quotaUnavailableResponse()
  }
  const cutover = await legacyLeaseCutover(storage)
  if (cutover) return cutover
  return agentLeaseRoute({ request, url, db, agent })
}