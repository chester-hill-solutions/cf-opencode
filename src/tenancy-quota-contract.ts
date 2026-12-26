/** Stable quota contract: refusal shape, policies, pure hooks and HTTP helpers. */

export const QUOTA_LIMITS = ["containers", "container_minutes", "storage", "usage_usd"] as const
export type QuotaLimit = (typeof QUOTA_LIMITS)[number]
export const QUOTA_SCOPES = ["agent", "tenant", "account"] as const
export type QuotaScope = (typeof QUOTA_SCOPES)[number]

export const LEASE_TTL_MS = 10 * 60_000
export const LEASE_TTL_MIN_MS = 60_000
export const LEASE_TTL_MAX_MS = 6 * 60 * 60_000
export const MS_PER_MINUTE = 60_000
export const MS_PER_DAY = 86_400_000

export interface QuotaRefusalDetail {
  /** Named quota dimension. */
  limit: QuotaLimit
  scope: QuotaScope
  used: number
  /** Numeric ceiling. (The design brief's sample had a duplicate "limit" key.) */
  max: number
  retryAt?: string
  metric?: "bytes" | "objects"
  /** Usage cost is unresolved (unknown is a blocker, never zero free headroom). */
  unknown?: true
  unknownSourceIDs?: string[]
}

export interface QuotaRefusal {
  ok: false
  error: string
  code: "quota_exceeded"
  quota: QuotaRefusalDetail
}

/** Durable/status-safe blocked state derived from a quota refusal. */
export interface QuotaBlock {
  code: "quota_exceeded"
  limit: QuotaLimit
  scope: QuotaScope
  used: number
  max: number
  retryAt?: string
  metric?: "bytes" | "objects"
  unknown?: true
  unknownSourceIDs?: string[]
  state?: "blocked" | "stopped"
  at?: number
}

export function quotaBlockFromRefusal(
  refusal: QuotaRefusal,
  state: "blocked" | "stopped" = "blocked",
  at: number = Date.now(),
): QuotaBlock {
  return { code: refusal.code, ...refusal.quota, state, at }
}

export interface QuotaRefusalInput {
  limit: QuotaLimit
  scope: QuotaScope
  used: number
  max: number
  retryAt?: string
  metric?: "bytes" | "objects"
  unknown?: true
  unknownSourceIDs?: string[]
}

export function quotaRefusal(input: QuotaRefusalInput): QuotaRefusal {
  const { limit, scope, used, max, retryAt, metric, unknown, unknownSourceIDs } = input
  return {
    ok: false,
    error: `quota exceeded: ${limit}`,
    code: "quota_exceeded",
    quota: {
      limit,
      scope,
      used,
      max,
      ...(retryAt ? { retryAt } : {}),
      ...(metric ? { metric } : {}),
      ...(unknown ? { unknown: true as const } : {}),
      ...(unknownSourceIDs?.length ? { unknownSourceIDs } : {}),
    },
  }
}

export type QuotaErrorCode =
  | "invalid_policy"
  | "invalid_identity"
  | "invalid_ttl"
  | "invalid_window"
  | "tenant_not_found"
  | "agent_not_found"

export class QuotaError extends Error {
  readonly code: QuotaErrorCode

  constructor(code: QuotaErrorCode, message: string = code) {
    super(message)
    this.name = "QuotaError"
    this.code = code
  }
}

export interface AccountQuotaPolicy {
  maxContainers: number
  updatedAt: number
}

export interface TenantQuotaPolicy {
  tenantID: string
  maxContainers: number
  containerMinutesDaily: number | null
  storageBytes: number | null
  storageObjects: number | null
  usageUSDaily: number | null
  updatedAt: number
}

export interface AgentQuotaPolicy {
  tenantID: string
  agentID: string
  maxContainers: number
  updatedAt: number
}

export interface TenantQuotaPolicyInput {
  maxContainers: number
  containerMinutesDaily?: number | null
  storageBytes?: number | null
  storageObjects?: number | null
  usageUSDaily?: number | null
}

export interface QuotaOptions {
  now?: number
}

export interface LeaseIdentity {
  tenantID: string
  agentID: string
  leaseID: string
}

export interface LeaseAcquireInput extends LeaseIdentity {
  ttlMs?: number
}

export interface QuotaLeaseRecord {
  leaseID: string
  tenantID: string
  agentID: string
  acquiredAt: number
  renewedAt: number
  expiresAt: number
  meteredUntil: number
}

export interface ActiveScopeCounts {
  agent: number
  tenant: number
  account: number
}

export type QuotaLeaseAcquireResult =
  | { kind: "granted"; lease: QuotaLeaseRecord; refreshed: boolean; active: ActiveScopeCounts }
  | { kind: "refused"; refusal: QuotaRefusal }
  | { kind: "conflict" }
  | { kind: "invalid"; reason: string }
  | { kind: "unavailable"; reason: string }

export type QuotaLeaseRenewResult =
  | { kind: "renewed"; lease: QuotaLeaseRecord; active: ActiveScopeCounts }
  | { kind: "refused"; refusal: QuotaRefusal }
  | { kind: "not_found" }
  | { kind: "invalid"; reason: string }
  | { kind: "unavailable"; reason: string }

export type QuotaLeaseReleaseResult =
  | { kind: "released"; released: boolean }
  | { kind: "invalid"; reason: string }
  | { kind: "unavailable"; reason: string }

export type QuotaLeaseSweepResult =
  | { kind: "ok"; expired: number }
  | { kind: "invalid"; reason: string }
  | { kind: "unavailable"; reason: string }

export interface ContainerMinuteIntervalInput extends LeaseIdentity {
  startedAt: number
  endedAt: number
  recordedAt?: number
}

export type ContainerMinuteRecordResult =
  | { kind: "recorded"; recorded: boolean; intervalID: string }
  | { kind: "invalid"; reason: string }
  | { kind: "unavailable"; reason: string }

export interface UtcDayWindow {
  day: string
  startMs: number
  endMs: number
}

export interface TenantContainerMinuteUsage {
  tenantID: string
  day: string
  usedMs: number
  usedMinutes: number
  limitMinutes: number | null
}

export type TenantContainerMinuteUsageResult =
  | { kind: "ok"; usage: TenantContainerMinuteUsage }
  | { kind: "invalid"; reason: string }
  | { kind: "unavailable"; reason: string }

export function requireQuotaTimestamp(value: unknown, code: QuotaErrorCode = "invalid_window"): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new QuotaError(code, "now must be a finite nonnegative timestamp")
  }
  return Math.floor(value)
}

export function utcDayWindow(now: number): UtcDayWindow {
  const at = requireQuotaTimestamp(now)
  const day = new Date(at).toISOString().slice(0, 10)
  const startMs = Date.parse(`${day}T00:00:00.000Z`)
  return { day, startMs, endMs: startMs + MS_PER_DAY }
}

export function activeLeaseInterval(input: {
  meteredUntil: number
  expiresAt: number
}, at: number): { startedAt: number; endedAt: number; durationMs: number } | undefined {
  const endedAt = Math.min(at, input.expiresAt)
  if (endedAt <= input.meteredUntil) return undefined
  return { startedAt: input.meteredUntil, endedAt, durationMs: endedAt - input.meteredUntil }
}

export interface StorageCeilingInput {
  limitBytes: number | null
  limitObjects: number | null
  usedBytes: number
  usedObjects: number
  addBytes: number
  addObjects: number
}

export type StorageCeilingOutcome =
  | { kind: "allowed"; usedBytes: number; usedObjects: number }
  | { kind: "refused"; refusal: QuotaRefusal }

export function requireFiniteNonNegative(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new QuotaError("invalid_policy", `${field} must be a finite nonnegative number`)
  }
  return value
}

/** Pure pre-commit hook for storage bytes/object ceilings (R1-8b write path). */
export function evaluateStorageCeiling(input: StorageCeilingInput): StorageCeilingOutcome {
  const usedBytes = requireFiniteNonNegative(input.usedBytes, "usedBytes")
  const usedObjects = requireFiniteNonNegative(input.usedObjects, "usedObjects")
  const addBytes = requireFiniteNonNegative(input.addBytes, "addBytes")
  const addObjects = requireFiniteNonNegative(input.addObjects, "addObjects")
  const nextBytes = usedBytes + addBytes
  const nextObjects = usedObjects + addObjects
  if (input.limitBytes !== null && nextBytes > input.limitBytes) {
    return {
      kind: "refused",
      refusal: quotaRefusal({
        limit: "storage", scope: "tenant", used: nextBytes, max: input.limitBytes, metric: "bytes",
      }),
    }
  }
  if (input.limitObjects !== null && nextObjects > input.limitObjects) {
    return {
      kind: "refused",
      refusal: quotaRefusal({
        limit: "storage", scope: "tenant", used: nextObjects, max: input.limitObjects, metric: "objects",
      }),
    }
  }
  return { kind: "allowed", usedBytes: nextBytes, usedObjects: nextObjects }
}

export interface UsageCeilingInput {
  limitUSD: number | null
  actualUSD: number
  reservedUSD: number
  /** null means the requested call's price is unknown, never zero. */
  requestedUSD: number | null
  unknownSourceIDs?: readonly string[]
  now?: number
}

export type UsageCeilingOutcome =
  | { kind: "allowed"; usedUSD: number; limitUSD: number | null }
  | { kind: "refused"; refusal: QuotaRefusal }
  | {
      kind: "unknown"
      limit: "usage_usd"
      scope: "tenant"
      knownUSD: number
      limitUSD: number | null
      unknownSourceIDs: string[]
    }

/**
 * Pure admission hook for the tenant USD ceiling. Any unknown amount is a
 * blocker, never zero headroom; known subtotals remain visible for operators.
 */
export function evaluateUsageCeiling(input: UsageCeilingInput): UsageCeilingOutcome {
  const actualUSD = requireFiniteNonNegative(input.actualUSD, "actualUSD")
  const reservedUSD = requireFiniteNonNegative(input.reservedUSD, "reservedUSD")
  const knownSubtotal = actualUSD + reservedUSD
  const limitUSD = input.limitUSD === null ? null : requireFiniteNonNegative(input.limitUSD, "limitUSD")
  const requested = input.requestedUSD === null ? null : requireFiniteNonNegative(input.requestedUSD, "requestedUSD")
  const unknown = [...(input.unknownSourceIDs ?? [])]
  if (requested === null) {
    unknown.push("requested")
    return {
      kind: "unknown", limit: "usage_usd", scope: "tenant",
      knownUSD: knownSubtotal, limitUSD, unknownSourceIDs: unknown,
    }
  }
  if (unknown.length > 0) {
    return {
      kind: "unknown", limit: "usage_usd", scope: "tenant",
      knownUSD: knownSubtotal, limitUSD, unknownSourceIDs: unknown,
    }
  }
  const usedUSD = knownSubtotal + requested
  if (limitUSD === null) return { kind: "allowed", usedUSD, limitUSD }
  if (usedUSD > limitUSD) {
    const retryAt = input.now === undefined
      ? undefined
      : new Date(utcDayWindow(input.now).endMs).toISOString()
    return {
      kind: "refused",
      refusal: quotaRefusal({
        limit: "usage_usd", scope: "tenant", used: usedUSD, max: limitUSD,
        ...(retryAt ? { retryAt } : {}),
      }),
    }
  }
  return { kind: "allowed", usedUSD, limitUSD }
}

function retryAfterHeader(retryAt: string | undefined, now: number): Record<string, string> {
  if (!retryAt) return {}
  const target = Date.parse(retryAt)
  if (!Number.isFinite(target)) return {}
  return { "Retry-After": String(Math.max(1, Math.ceil((target - now) / 1000))) }
}

export function quotaRefusalResponse(
  refusal: QuotaRefusal,
  options?: QuotaOptions,
): Response {
  const now = options?.now ?? Date.now()
  return Response.json(refusal, {
    status: 429,
    headers: retryAfterHeader(refusal.quota.retryAt, now),
  })
}

export function quotaUnavailableResponse(): Response {
  return Response.json({
    ok: false,
    code: "quota_unavailable",
    error: "quota authority unavailable",
  }, { status: 503 })
}

type AuthorityFailure =
  | { kind: "refused"; refusal: QuotaRefusal }
  | { kind: "unavailable" }

function authorityFailureResponse(result: AuthorityFailure, options?: QuotaOptions): Response {
  return result.kind === "refused"
    ? quotaRefusalResponse(result.refusal, options)
    : quotaUnavailableResponse()
}

export function quotaLeaseResponse(
  result: QuotaLeaseAcquireResult,
  options?: QuotaOptions,
): Response {
  if (result.kind === "refused" || result.kind === "unavailable") {
    return authorityFailureResponse(result, options)
  }
  if (result.kind === "granted") {
    return Response.json({
      ok: true,
      granted: true,
      refreshed: result.refreshed,
      lease: result.lease,
      active: result.active,
    })
  }
  if (result.kind === "conflict") {
    return Response.json({ ok: false, code: "lease_conflict", error: "lease is held by another scope" }, { status: 409 })
  }
  return Response.json({ ok: false, code: "invalid_request", error: result.reason }, { status: 400 })
}

export function quotaRenewResponse(
  result: QuotaLeaseRenewResult,
  options?: QuotaOptions,
): Response {
  if (result.kind === "refused" || result.kind === "unavailable") {
    return authorityFailureResponse(result, options)
  }
  if (result.kind === "renewed") {
    return Response.json({ ok: true, renewed: true, lease: result.lease, active: result.active })
  }
  if (result.kind === "not_found") {
    return Response.json({ ok: false, code: "lease_not_found", error: "active lease not found" }, { status: 404 })
  }
  return Response.json({ ok: false, code: "invalid_request", error: result.reason }, { status: 400 })
}

export function quotaReleaseResponse(result: QuotaLeaseReleaseResult): Response {
  if (result.kind === "unavailable") return quotaUnavailableResponse()
  if (result.kind === "released") return Response.json({ ok: true, released: result.released })
  return Response.json({ ok: false, code: "invalid_request", error: result.reason }, { status: 400 })
}
