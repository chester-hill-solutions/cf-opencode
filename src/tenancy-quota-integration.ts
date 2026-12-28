/**
 * R1-8b quota integration ports: admission preflight, tenant USD holds,
 * storage ownership, and status projections over the 0005/0006 D1 tables.
 *
 * Every mutation that can grant capacity is a single conditional statement.
 * Missing policies or database failures return { kind: "unavailable" } so
 * callers fail closed (HTTP 503) rather than treating an outage as headroom.
 */

import {
  MS_PER_MINUTE,
  containerRefusal,
  evaluateStorageCeiling,
  evaluateUsageCeiling,
  quotaRefusal,
  utcDayWindow,
  type QuotaDatabase,
  type QuotaLeaseRecord,
  type QuotaLimit,
  type QuotaOptions,
  type QuotaRefusal,
} from "./tenancy-quota"
import {
  POLICY_CONTEXT_SQL,
  POLICY_COUNTS_SQL,
  SCOPE_COUNTS_SQL,
  type QuotaPolicyContextRow,
  type QuotaScopeCountsRow,
} from "./tenancy-quota-sql"
import { changedRows, validTenantID, type TenancyBoundStatement, type TenancyDatabase } from "./tenancy"
import {
  PROJECTED_MINUTE_USAGE_SQL, RESERVE_STORAGE_OBJECT_SQL, RESERVE_USAGE_HOLD_SQL, STORAGE_USAGE_SQL,
  SYNC_USAGE_DAILY_SQL, UNKNOWN_USAGE_SOURCES_SQL, USAGE_DAY_SQL, USAGE_HOLDS_SQL,
} from "./tenancy-quota-integration-sql"
const USAGE_HOLD_TTL_MS = 24 * 60 * 60_000
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
export function timestamp(options?: QuotaOptions): number {
  const now = options?.now ?? Date.now()
  if (typeof now !== "number" || !Number.isFinite(now) || now < 0) throw new Error("now must be a finite nonnegative timestamp")
  return Math.floor(now)
}
function validDay(day: unknown): day is string {
  return typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)
}
function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}
function scalarNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}
export interface QuotaScopeBand {
  used: number
  limit: number
  retryAt?: string
}
export interface QuotaLimitsView {
  tenantID: string
  agentID: string
  day: string
  limits: {
    containers: {
      agent: QuotaScopeBand
      tenant: QuotaScopeBand
      account: QuotaScopeBand
    }
    container_minutes: {
      scope: "tenant"
      day: string
      usedMs: number
      usedMinutes: number
      limitMinutes: number | null
      retryAt: string
    }
    storage: {
      scope: "tenant"
      usedBytes: number
      limitBytes: number | null
      usedObjects: number
      limitObjects: number | null
    }
    usage_usd: {
      scope: "tenant"
      day: string
      actualUSD: number
      reservedUSD: number
      usedUSD: number
      limitUSD: number | null
      unknown: boolean
      unknownSourceIDs: string[]
      retryAt: string
    }
  }
}
export type QuotaLimitsResult =
  | { kind: "ok"; view: QuotaLimitsView }
  | { kind: "unconfigured"; reason: string }
  | { kind: "unavailable"; reason: string }
export type QuotaAdmissionCheck =
  | { kind: "allowed" }
  | { kind: "skipped"; reason: string }
  | { kind: "refused"; refusal: QuotaRefusal }
  | { kind: "unavailable"; reason: string }
interface UsageDayRow {
  actual_usd: number
  unknown: number
  unknown_sources: string | null
}
interface StorageUsageRow {
  used_bytes: number
  used_objects: number
}
interface StorageObjectRow {
  object_key: string
  tenant_id: string
  agent_id: string
  bytes: number
  updated_at: number
}

export async function readContext(db: QuotaDatabase, tenantID: string, agentID: string): Promise<QuotaPolicyContextRow | null> {
  return db.prepare(POLICY_CONTEXT_SQL).bind(tenantID, agentID).first<QuotaPolicyContextRow>()
}

export async function readScopeCounts(db: QuotaDatabase, tenantID: string, agentID: string, now: number): Promise<QuotaScopeCountsRow | null> {
  return db.prepare(SCOPE_COUNTS_SQL).bind(tenantID, agentID, now).first<QuotaScopeCountsRow>()
}

async function readStorageUsage(db: QuotaDatabase, tenantID: string): Promise<StorageUsageRow> {
  const row = await db.prepare(STORAGE_USAGE_SQL).bind(tenantID).first<StorageUsageRow>()
  return { used_bytes: scalarNumber(row?.used_bytes), used_objects: scalarNumber(row?.used_objects) }
}

function decodeUnknownSources(raw: string | null): string[] {
  if (!raw) return []
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return [] }
  if (!Array.isArray(parsed)) return []
  return parsed.filter((item): item is string => typeof item === "string")
}

async function readUnknownUsageSources(db: QuotaDatabase, tenantID: string, day: string): Promise<string[]> {
  const { results } = await db.prepare(UNKNOWN_USAGE_SOURCES_SQL).bind(tenantID, day)
    .all<{ agent_id: string; unknown_sources: string | null }>()
  const ids = results.flatMap(entry => {
    const parsed = decodeUnknownSources(entry.unknown_sources)
    return parsed.length ? parsed : [`agent:${entry.agent_id}`]
  })
  return ids.length ? ids : ["unknown_usage"]
}

async function readUsageDay(db: QuotaDatabase, tenantID: string, day: string): Promise<{ actualUSD: number; unknownSourceIDs: string[] }> {
  const row = await db.prepare(USAGE_DAY_SQL).bind(tenantID, day).first<UsageDayRow>()
  if (row?.unknown !== 1) return { actualUSD: finiteNonNegative(row?.actual_usd) ?? 0, unknownSourceIDs: [] }
  const unknownSourceIDs = await readUnknownUsageSources(db, tenantID, day)
  return { actualUSD: finiteNonNegative(row?.actual_usd) ?? 0, unknownSourceIDs }
}

async function readUsageHolds(db: QuotaDatabase, tenantID: string, day: string, now: number): Promise<number> {
  const row = await db.prepare(USAGE_HOLDS_SQL).bind(tenantID, day, now).first<{ reserved_usd?: number }>()
  return finiteNonNegative(row?.reserved_usd) ?? 0
}

function storageRefusal(input: {
  limitBytes: number | null
  limitObjects: number | null
  usedBytes: number
  usedObjects: number
  addBytes: number
  addObjects: number
}): QuotaRefusal | undefined {
  const outcome = evaluateStorageCeiling(input)
  return outcome.kind === "refused" ? outcome.refusal : undefined
}

function usageRefusal(input: {
  limitUSD: number | null
  actualUSD: number
  reservedUSD: number
  requestedUSD: number | null
  unknownSourceIDs: string[]
  now: number
}): QuotaRefusal | undefined {
  const outcome = evaluateUsageCeiling(input)
  if (outcome.kind === "allowed") return undefined
  if (outcome.kind === "refused") return outcome.refusal
  return quotaRefusal({
    limit: "usage_usd", scope: "tenant", used: outcome.knownUSD,
    max: outcome.limitUSD ?? 0, unknown: true,
    unknownSourceIDs: outcome.unknownSourceIDs,
    ...(input.now >= 0 ? { retryAt: new Date(utcDayWindow(input.now).endMs).toISOString() } : {}),
  })
}

function contextPolicies(
  context: QuotaPolicyContextRow,
  tenantCap: number,
  accountCap: number,
): { tenantCap: number; accountCap: number; agentCap: number } {
  return {
    tenantCap,
    accountCap,
    agentCap: Math.min(tenantCap, context.agent_cap ?? tenantCap),
  }
}

function diagnoseConcurrency(
  caps: { agent: number | null; tenant: number; account: number },
  counts: QuotaScopeCountsRow,
): QuotaRefusal | undefined {
  if (caps.agent !== null && counts.agent_used >= caps.agent) return containerRefusal("agent", counts.agent_used, caps.agent, counts.agent_retry)
  if (counts.tenant_used >= caps.tenant) return containerRefusal("tenant", counts.tenant_used, caps.tenant, counts.tenant_retry)
  if (counts.account_used >= caps.account) return containerRefusal("account", counts.account_used, caps.account, counts.account_retry)
  return undefined
}

export interface QuotaAdmissionInput {
  tenantID: string
  agentID: string
  /** Cost of the call being admitted; null means unknown and blocks under a ceiling. */
  requestedUSD?: number | null
}

interface TenantUsagePolicyRow {
  storage_bytes: number | null
  storage_objects: number | null
  usage_usd_daily: number | null
}

async function readTenantUsagePolicy(db: QuotaDatabase, tenantID: string): Promise<TenantUsagePolicyRow | null> {
  return db.prepare(
    `SELECT storage_bytes, storage_objects, usage_usd_daily
       FROM tenant_quota_policies WHERE tenant_id = ?1`,
  ).bind(tenantID).first<TenantUsagePolicyRow>()
}

async function minutesPreflightRefusal(input: {
  db: QuotaDatabase; tenantID: string; limit: number; day: ReturnType<typeof utcDayWindow>; now: number
}): Promise<QuotaRefusal | undefined> {
  const { db, tenantID, limit, day, now } = input
  const row = await db.prepare(PROJECTED_MINUTE_USAGE_SQL).bind(tenantID, day.startMs, day.endMs, now)
    .first<{ used_ms?: number }>()
  const usedMs = finiteNonNegative(row?.used_ms) ?? 0
  if (usedMs < limit * MS_PER_MINUTE) return undefined
  return quotaRefusal({
    limit: "container_minutes", scope: "tenant", used: usedMs / MS_PER_MINUTE, max: limit,
    retryAt: new Date(day.endMs).toISOString(),
  })
}

function storagePreflightRefusal(storage: StorageUsageRow, policy: TenantUsagePolicyRow): QuotaRefusal | undefined {
  if (policy.storage_bytes !== null && storage.used_bytes >= policy.storage_bytes) {
    return quotaRefusal({ limit: "storage", scope: "tenant", used: storage.used_bytes, max: policy.storage_bytes, metric: "bytes" })
  }
  if (policy.storage_objects !== null && storage.used_objects >= policy.storage_objects) {
    return quotaRefusal({ limit: "storage", scope: "tenant", used: storage.used_objects, max: policy.storage_objects, metric: "objects" })
  }
  return undefined
}

async function usagePreflightRefusal(input: {
  db: QuotaDatabase
  tenantID: string
  limit: number
  requestedUSD: number | null | undefined
  day: ReturnType<typeof utcDayWindow>
  now: number
}): Promise<QuotaRefusal | undefined> {
  const { db, tenantID, limit, requestedUSD, day, now } = input
  const [usage, reserved] = await Promise.all([readUsageDay(db, tenantID, day.day), readUsageHolds(db, tenantID, day.day, now)])
  return usageRefusal({
    limitUSD: limit, actualUSD: usage.actualUSD, reservedUSD: reserved,
    requestedUSD: requestedUSD === undefined ? 0.1 : requestedUSD,
    unknownSourceIDs: usage.unknownSourceIDs, now,
  })
}

/**
 * Validate capacity and quotas before a turn/budget hold is created. This is
 * read-only for the lease table; the atomic lease acquire still owns the slot.
 */
export type AgentPolicyContext =
  | { ok: true; context: QuotaPolicyContextRow; counts: QuotaScopeCountsRow; caps: { tenantCap: number; accountCap: number; agentCap: number } }
  | { ok: false; reason: "not_registered" | "not_configured" | "counts_unavailable" }

export async function readAgentPolicyContext(
  db: QuotaDatabase, tenantID: string, agentID: string, now: number,
): Promise<AgentPolicyContext> {
  const row = await db.prepare(POLICY_COUNTS_SQL).bind(tenantID, agentID, now)
    .first<QuotaPolicyContextRow & QuotaScopeCountsRow>()
  if (!row) return { ok: false, reason: "not_registered" }
  const { tenant_cap, account_cap, agent_cap, container_minutes_daily, ...counts } = row
  const context = { tenant_cap, account_cap, agent_cap, container_minutes_daily }
  if (context.tenant_cap === null || context.account_cap === null) return { ok: false, reason: "not_configured" }
  return { ok: true, context, counts, caps: contextPolicies(context, context.tenant_cap, context.account_cap) }
}

interface PreflightBasis {
  context: QuotaPolicyContextRow
  counts: QuotaScopeCountsRow
  day: ReturnType<typeof utcDayWindow>
  now: number
}

async function resolvePreflightBasis(
  db: QuotaDatabase, input: QuotaAdmissionInput, options?: QuotaOptions,
): Promise<PreflightBasis | QuotaAdmissionCheck> {
  if (!validTenantID(input.tenantID) || !validTenantID(input.agentID)) {
    return { kind: "unavailable", reason: "tenant or agent identity is invalid" }
  }
  let now: number
  try { now = timestamp(options) } catch (error) { return { kind: "unavailable", reason: errorMessage(error) } }
  const resolved = await readAgentPolicyContext(db, input.tenantID, input.agentID, now)
  if (!resolved.ok) {
    const reason = resolved.reason === "not_registered" ? "tenant or agent is not registered"
      : resolved.reason === "not_configured" ? "quota policy is not configured" : "quota scope counts are unavailable"
    return { kind: "unavailable", reason }
  }
  const { context, counts, caps } = resolved
  const concurrency = diagnoseConcurrency({
    agent: context.agent_cap !== null && context.agent_cap <= caps.tenantCap ? context.agent_cap : null,
    tenant: caps.tenantCap,
    account: caps.accountCap,
  }, counts)
  if (concurrency) return { kind: "refused", refusal: concurrency }
  return { context, counts, day: utcDayWindow(now), now }
}

export async function preflightQuotaAdmission(
  db: QuotaDatabase,
  input: QuotaAdmissionInput,
  options?: QuotaOptions,
): Promise<QuotaAdmissionCheck> {
  try {
    const basis = await resolvePreflightBasis(db, input, options)
    if ("kind" in basis) return basis
    const { context, day, now } = basis
    if (context.container_minutes_daily !== null) {
      const minutes = await minutesPreflightRefusal({ db, tenantID: input.tenantID, limit: context.container_minutes_daily, day, now })
      if (minutes) return { kind: "refused", refusal: minutes }
    }
    const policy = await readTenantUsagePolicy(db, input.tenantID)
    if (!policy) return { kind: "unavailable", reason: "quota policy is not configured" }
    const storage = storagePreflightRefusal(await readStorageUsage(db, input.tenantID), policy)
    if (storage) return { kind: "refused", refusal: storage }
    if (policy.usage_usd_daily !== null) {
      const refusal = await usagePreflightRefusal({
        db, tenantID: input.tenantID, limit: policy.usage_usd_daily, requestedUSD: input.requestedUSD, day, now,
      })
      if (refusal) return { kind: "refused", refusal }
    }
    return { kind: "allowed" }
  } catch (error) {
    return { kind: "unavailable", reason: errorMessage(error) }
  }
}

export type QuotaUsageHoldResult =
  | { kind: "held"; holdID: string; day: string }
  | { kind: "skipped" }
  | { kind: "refused"; refusal: QuotaRefusal }
  | { kind: "unavailable"; reason: string }

type ParsedUsageHold =
  | { ok: true; holdID: string; tenantID: string; agentID: string; amountUSD: number; now: number }
  | { ok: false; result: QuotaUsageHoldResult }

function parseUsageHoldInput(
  input: { holdID: string; tenantID: string; agentID: string; amountUSD: number },
  options?: QuotaOptions,
): ParsedUsageHold {
  if (!validTenantID(input.tenantID) || !validTenantID(input.agentID)) {
    return { ok: false, result: { kind: "unavailable", reason: "tenant or agent identity is invalid" } }
  }
  if (typeof input.holdID !== "string" || input.holdID.length < 1 || input.holdID.length > 256) {
    return { ok: false, result: { kind: "unavailable", reason: "hold id is invalid" } }
  }
  const amountUSD = finiteNonNegative(input.amountUSD)
  if (amountUSD === undefined) {
    return { ok: false, result: { kind: "unavailable", reason: "hold amount must be finite and nonnegative" } }
  }
  try {
    const now = timestamp(options)
    return { ok: true, holdID: input.holdID, tenantID: input.tenantID, agentID: input.agentID, amountUSD, now }
  } catch (error) {
    return { ok: false, result: { kind: "unavailable", reason: errorMessage(error) } }
  }
}

async function existingUsageHoldResult(
  db: QuotaDatabase, holdID: string, input: { tenantID: string; agentID: string; amountUSD: number }, day: string,
): Promise<QuotaUsageHoldResult | undefined> {
  const existing = await db.prepare(
    "SELECT hold_id, tenant_id, agent_id, day, amount_usd, expires_at FROM quota_usage_holds WHERE hold_id = ?1",
  ).bind(holdID).first<{ tenant_id: string; agent_id: string; day: string; amount_usd: number }>()
  if (!existing) return undefined
  if (existing.tenant_id !== input.tenantID || existing.agent_id !== input.agentID ||
    existing.amount_usd !== input.amountUSD || existing.day !== day) {
    return { kind: "unavailable", reason: "usage hold identity conflict" }
  }
  return { kind: "held", holdID, day }
}

async function diagnoseUsageHoldFailure(
  db: QuotaDatabase, input: { holdID: string; tenantID: string; agentID: string; amountUSD: number },
  day: ReturnType<typeof utcDayWindow>, now: number,
): Promise<QuotaUsageHoldResult> {
  const [context, policy] = await Promise.all([
    readContext(db, input.tenantID, input.agentID), readTenantUsagePolicy(db, input.tenantID),
  ])
  if (!context || !policy || context.tenant_cap === null || context.account_cap === null) {
    return { kind: "unavailable", reason: "quota policy is not configured" }
  }
  if (policy.usage_usd_daily === null) return { kind: "held", holdID: input.holdID, day: day.day }
  const [usage, reserved] = await Promise.all([
    readUsageDay(db, input.tenantID, day.day), readUsageHolds(db, input.tenantID, day.day, now),
  ])
  const refusal = usageRefusal({
    limitUSD: policy.usage_usd_daily, actualUSD: usage.actualUSD, reservedUSD: reserved,
    requestedUSD: input.amountUSD, unknownSourceIDs: usage.unknownSourceIDs, now,
  })
  if (refusal) return { kind: "refused", refusal }
  return { kind: "unavailable", reason: "usage hold decision could not be confirmed" }
}

/** Atomically reserve tenant USD headroom under a budget reservation ID. */
export async function reserveQuotaUsageHold(
  db: QuotaDatabase,
  input: { holdID: string; tenantID: string; agentID: string; amountUSD: number },
  options?: QuotaOptions,
): Promise<QuotaUsageHoldResult> {
  const parsed = parseUsageHoldInput(input, options)
  if (!parsed.ok) return parsed.result
  const { now } = parsed
  const day = utcDayWindow(now)
  try {
    const existing = await existingUsageHoldResult(db, parsed.holdID, parsed, day.day)
    if (existing) return existing
    const result = await db.prepare(RESERVE_USAGE_HOLD_SQL)
      .bind(parsed.holdID, day.day, parsed.amountUSD, now, now + USAGE_HOLD_TTL_MS, parsed.agentID, parsed.tenantID)
      .run()
    if (changedRows(result) === 1) return { kind: "held", holdID: parsed.holdID, day: day.day }
    return await diagnoseUsageHoldFailure(db, parsed, day, now)
  } catch (error) {
    return { kind: "unavailable", reason: errorMessage(error) }
  }
}

export async function releaseQuotaUsageHold(
  db: QuotaDatabase,
  input: { holdID: string; tenantID: string; agentID: string },
): Promise<{ kind: "released"; released: boolean } | { kind: "unavailable"; reason: string }> {
  if (!validTenantID(input.tenantID) || !validTenantID(input.agentID) ||
    typeof input.holdID !== "string" || !input.holdID) {
    return { kind: "unavailable", reason: "usage hold identity is invalid" }
  }
  try {
    const result = await db.prepare(
      "DELETE FROM quota_usage_holds WHERE hold_id = ?1 AND tenant_id = ?2 AND agent_id = ?3",
    ).bind(input.holdID, input.tenantID, input.agentID).run()
    return { kind: "released", released: changedRows(result) === 1 }
  } catch (error) {
    return { kind: "unavailable", reason: errorMessage(error) }
  }
}

export type QuotaUsageSyncResult =
  | { kind: "ok"; updatedAt: number }
  | { kind: "not_registered" }
  | { kind: "invalid"; reason: string }
  | { kind: "unavailable"; reason: string }

function validateUsageSync(
  input: { tenantID: string; agentID: string; day: string; actualUSD: number },
  options?: QuotaOptions,
): { ok: true; actualUSD: number; now: number } | { ok: false; result: QuotaUsageSyncResult } {
  if (!validTenantID(input.tenantID) || !validTenantID(input.agentID) || !validDay(input.day)) {
    return { ok: false, result: { kind: "invalid", reason: "tenant, agent or day is invalid" } }
  }
  const actualUSD = finiteNonNegative(input.actualUSD)
  if (actualUSD === undefined) return { ok: false, result: { kind: "invalid", reason: "actualUSD must be finite and nonnegative" } }
  try { return { ok: true, actualUSD, now: timestamp(options) } } catch (error) {
    return { ok: false, result: { kind: "invalid", reason: errorMessage(error) } }
  }
}

/** Mirror one Settings agent's settled UTC-day spend into the tenant usage ledger. */
export async function syncQuotaUsageDaily(
  db: QuotaDatabase,
  input: { tenantID: string; agentID: string; day: string; actualUSD: number; unknown?: boolean; unknownSourceIDs?: string[] },
  options?: QuotaOptions,
): Promise<QuotaUsageSyncResult> {
  const parsed = validateUsageSync(input, options)
  if (!parsed.ok) return parsed.result
  const sources = (input.unknownSourceIDs ?? []).filter((value): value is string => typeof value === "string")
  const unknown = input.unknown === true || sources.length > 0
  try {
    const result = await db.prepare(SYNC_USAGE_DAILY_SQL).bind(
      input.agentID, input.tenantID, input.day, parsed.actualUSD, unknown ? 1 : 0,
      sources.length ? JSON.stringify(sources) : null, parsed.now,
    ).run()
    return changedRows(result) === 1 ? { kind: "ok", updatedAt: parsed.now } : { kind: "not_registered" }
  } catch (error) {
    return { kind: "unavailable", reason: errorMessage(error) }
  }
}

export interface QuotaStoragePrevious {
  bytes: number
  agentID: string
}

export type QuotaStorageReserveResult =
  | { kind: "allowed"; previous?: QuotaStoragePrevious; inserted: boolean }
  | { kind: "skipped" }
  | { kind: "refused"; refusal: QuotaRefusal }
  | { kind: "unavailable"; reason: string }

type ParsedStorageWrite =
  | { ok: true; tenantID: string; agentID: string; objectKey: string; bytes: number; now: number }
  | { ok: false; result: QuotaStorageReserveResult }

function parseStorageWriteInput(
  input: { tenantID: string; agentID: string; objectKey: string; bytes: number },
  options?: QuotaOptions,
): ParsedStorageWrite {
  if (!validTenantID(input.tenantID) || !validTenantID(input.agentID) ||
    typeof input.objectKey !== "string" || input.objectKey.length < 1 || input.objectKey.length > 512) {
    return { ok: false, result: { kind: "unavailable", reason: "storage identity is invalid" } }
  }
  const bytes = finiteNonNegative(input.bytes)
  if (bytes === undefined || !Number.isSafeInteger(bytes)) {
    return { ok: false, result: { kind: "unavailable", reason: "storage bytes must be a finite nonnegative integer" } }
  }
  try {
    return { ok: true, tenantID: input.tenantID, agentID: input.agentID, objectKey: input.objectKey, bytes, now: timestamp(options) }
  } catch (error) {
    return { ok: false, result: { kind: "unavailable", reason: errorMessage(error) } }
  }
}

function storageWriteRefusal(
  policy: { storage_bytes: number | null; storage_objects: number | null },
  usage: StorageUsageRow, existing: StorageObjectRow | null, bytes: number,
): QuotaRefusal | undefined {
  return storageRefusal({
    limitBytes: policy.storage_bytes, limitObjects: policy.storage_objects,
    usedBytes: usage.used_bytes - (existing?.bytes ?? 0),
    usedObjects: usage.used_objects - (existing ? 1 : 0),
    addBytes: bytes, addObjects: 1,
  })
}

async function diagnoseStorageWriteFailure(
  db: QuotaDatabase,
  input: { tenantID: string; agentID: string; bytes: number },
  existing: StorageObjectRow | null,
  previous: QuotaStoragePrevious | undefined,
): Promise<QuotaStorageReserveResult> {
  const [context, policy] = await Promise.all([
    readContext(db, input.tenantID, input.agentID),
    db.prepare("SELECT storage_bytes, storage_objects FROM tenant_quota_policies WHERE tenant_id = ?1")
      .bind(input.tenantID).first<{ storage_bytes: number | null; storage_objects: number | null }>(),
  ])
  if (!context || !policy || context.tenant_cap === null || context.account_cap === null) {
    return { kind: "unavailable", reason: "quota policy is not configured" }
  }
  const allowed = { kind: "allowed" as const, ...(previous ? { previous } : {}), inserted: !existing }
  if (policy.storage_bytes === null && policy.storage_objects === null) return allowed
  const refusal = storageWriteRefusal(policy, await readStorageUsage(db, input.tenantID), existing, input.bytes)
  if (refusal) return { kind: "refused", refusal }
  return { kind: "unavailable", reason: "storage decision could not be confirmed" }
}

/** Atomically record an R2 object write against the tenant's storage ceiling. */
export async function reserveQuotaStorageWrite(
  db: QuotaDatabase,
  input: { tenantID: string; agentID: string; objectKey: string; bytes: number },
  options?: QuotaOptions,
): Promise<QuotaStorageReserveResult> {
  const parsed = parseStorageWriteInput(input, options)
  if (!parsed.ok) return parsed.result
  try {
    const existing = await db.prepare(
      "SELECT object_key, tenant_id, agent_id, bytes, updated_at FROM quota_storage_objects WHERE object_key = ?1",
    ).bind(parsed.objectKey).first<StorageObjectRow>()
    if (existing && existing.tenant_id !== parsed.tenantID) {
      return { kind: "unavailable", reason: "storage object belongs to another tenant" }
    }
    const previous = existing ? { bytes: existing.bytes, agentID: existing.agent_id } : undefined
    const result = await db.prepare(RESERVE_STORAGE_OBJECT_SQL)
      .bind(parsed.objectKey, parsed.bytes, parsed.now, parsed.agentID, parsed.tenantID).run()
    if (changedRows(result) === 1) return { kind: "allowed", ...(previous ? { previous } : {}), inserted: !existing }
    return await diagnoseStorageWriteFailure(db, parsed, existing, previous)
  } catch (error) {
    return { kind: "unavailable", reason: errorMessage(error) }
  }
}

export async function revertQuotaStorageWrite(
  db: QuotaDatabase,
  input: { tenantID: string; agentID: string; objectKey: string; previous?: QuotaStoragePrevious },
  options?: QuotaOptions,
): Promise<void> {
  let now: number
  try { now = timestamp(options) } catch { now = Date.now() }
  if (input.previous) {
    await db.prepare(
      `UPDATE quota_storage_objects
          SET bytes = ?2, agent_id = ?3, updated_at = ?4
        WHERE object_key = ?1 AND tenant_id = ?5`,
    ).bind(input.objectKey, input.previous.bytes, input.previous.agentID, now, input.tenantID).run()
    return
  }
  await db.prepare(
    "DELETE FROM quota_storage_objects WHERE object_key = ?1 AND tenant_id = ?2 AND agent_id = ?3",
  ).bind(input.objectKey, input.tenantID, input.agentID).run()
}

export async function releaseQuotaStorageObject(
  db: QuotaDatabase,
  objectKey: string,
): Promise<void> {
  if (typeof objectKey !== "string" || !objectKey) return
  await db.prepare("DELETE FROM quota_storage_objects WHERE object_key = ?1").bind(objectKey).run()
}

export interface QuotaLimitsSnapshotInput {
  tenantID: string
  agentID: string
}

function retryAtField(value: number | null): { retryAt?: string } {
  return value === null ? {} : { retryAt: new Date(value).toISOString() }
}

function buildLimitsView(input: {
  tenantID: string
  agentID: string
  context: QuotaPolicyContextRow
  policy: TenantUsagePolicyRow
  counts: QuotaScopeCountsRow
  minuteUsedMs: number
  storage: StorageUsageRow
  usageDay: { actualUSD: number; unknownSourceIDs: string[] }
  reservedUSD: number
  window: ReturnType<typeof utcDayWindow>
}): QuotaLimitsView {
  const { tenantID, agentID, context, policy, counts, minuteUsedMs, storage, usageDay, reservedUSD, window } = input
  const caps = contextPolicies(context, context.tenant_cap as number, context.account_cap as number)
  const dayResetAt = new Date(window.endMs).toISOString()
  return {
    tenantID, agentID, day: window.day,
    limits: {
      containers: {
        agent: { used: counts.agent_used, limit: caps.agentCap, ...retryAtField(counts.agent_retry) },
        tenant: { used: counts.tenant_used, limit: caps.tenantCap, ...retryAtField(counts.tenant_retry) },
        account: { used: counts.account_used, limit: caps.accountCap, ...retryAtField(counts.account_retry) },
      },
      container_minutes: {
        scope: "tenant", day: window.day, usedMs: minuteUsedMs, usedMinutes: minuteUsedMs / MS_PER_MINUTE,
        limitMinutes: context.container_minutes_daily, retryAt: dayResetAt,
      },
      storage: {
        scope: "tenant", usedBytes: storage.used_bytes, limitBytes: policy.storage_bytes,
        usedObjects: storage.used_objects, limitObjects: policy.storage_objects,
      },
      usage_usd: {
        scope: "tenant", day: window.day, actualUSD: usageDay.actualUSD, reservedUSD,
        usedUSD: usageDay.actualUSD + reservedUSD, limitUSD: policy.usage_usd_daily,
        unknown: usageDay.unknownSourceIDs.length > 0, unknownSourceIDs: usageDay.unknownSourceIDs,
        retryAt: dayResetAt,
      },
    },
  }
}

/** Name every quota dimension for one agent with tenant/account context. */
function parseLimitsSnapshot(
  input: QuotaLimitsSnapshotInput, options?: QuotaOptions,
): { ok: true; tenantID: string; agentID: string; now: number } | { ok: false; result: QuotaLimitsResult } {
  if (!validTenantID(input.tenantID) || !validTenantID(input.agentID)) {
    return { ok: false, result: { kind: "unavailable", reason: "tenant or agent identity is invalid" } }
  }
  try { return { ok: true, tenantID: input.tenantID, agentID: input.agentID, now: timestamp(options) } } catch (error) {
    return { ok: false, result: { kind: "unavailable", reason: errorMessage(error) } }
  }
}

async function loadQuotaLimitsView(
  db: QuotaDatabase, tenantID: string, agentID: string, now: number,
): Promise<QuotaLimitsResult> {
  const context = await readContext(db, tenantID, agentID)
  if (!context) return { kind: "unavailable", reason: "tenant or agent is not registered" }
  if (context.tenant_cap === null || context.account_cap === null) {
    return { kind: "unconfigured", reason: "quota policy is not configured" }
  }
  const window = utcDayWindow(now)
  const [policy, counts, minuteRow, storage, usageDay, reservedUSD] = await Promise.all([
    readTenantUsagePolicy(db, tenantID),
    readScopeCounts(db, tenantID, agentID, now),
    db.prepare(PROJECTED_MINUTE_USAGE_SQL).bind(tenantID, window.startMs, window.endMs, now).first<{ used_ms?: number }>(),
    readStorageUsage(db, tenantID),
    readUsageDay(db, tenantID, window.day),
    readUsageHolds(db, tenantID, window.day, now),
  ])
  if (!policy || !counts) return { kind: "unavailable", reason: "quota state is unavailable" }
  return {
    kind: "ok",
    view: buildLimitsView({
      tenantID, agentID, context, policy, counts,
      minuteUsedMs: finiteNonNegative(minuteRow?.used_ms) ?? 0,
      storage, usageDay, reservedUSD, window,
    }),
  }
}

export async function getQuotaLimitsView(
  db: QuotaDatabase,
  input: QuotaLimitsSnapshotInput,
  options?: QuotaOptions,
): Promise<QuotaLimitsResult> {
  const parsed = parseLimitsSnapshot(input, options)
  if (!parsed.ok) return parsed.result
  try {
    return await loadQuotaLimitsView(db, parsed.tenantID, parsed.agentID, parsed.now)
  } catch (error) {
    return { kind: "unavailable", reason: errorMessage(error) }
  }
}

/** Named quota dimensions for metric/alert labels (never tokens or ids). */
export function quotaMetricName(kind: "rejected" | "blocked" | "stopped" | "storage_rejected", limit?: QuotaLimit): string {
  return limit ? `quota.${kind}.${limit}` : `quota.${kind}`
}

/** Adapt a TenancyDatabase binding to the quota batch surface without unsafe casts. */
export function asQuotaDatabase(database: TenancyDatabase | undefined | null): QuotaDatabase | undefined {
  if (!database) return undefined
  const batch = Reflect.get(database, "batch")
  return {
    prepare: query => database.prepare(query),
    batch: statements => typeof batch === "function"
      ? (batch.call(database, statements) as Promise<readonly unknown[]>)
      : Promise.reject(new Error("quota database batch is unavailable")),
  }
}

export type { TenancyBoundStatement, QuotaLeaseRecord, QuotaDatabase }
