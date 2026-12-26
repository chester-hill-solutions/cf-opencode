/**
 * R1-8 tenancy quota authority core.
 *
 * The single source of truth for container leases, concurrency caps and
 * container-minute metering. Capacity is checked atomically inside the same
 * SQL statement that acquires or renews a lease, across agent, tenant and
 * account scopes, so concurrent requests cannot race past a ceiling.
 *
 * This module owns no routes or Settings DO wiring; R1-8b adapts HTTP and the
 * conversation lease intent machine to these functions. Every authority
 * decision fails closed: corrupt/missing policy state or a database error
 * returns { kind: "unavailable" } (HTTP 503), never "allowed".
 */

import {
  changedRows,
  validTenantID,
  type TenancyBoundStatement,
  type TenancyDatabase,
} from "./tenancy"
import {
  LEASE_TTL_MAX_MS,
  LEASE_TTL_MIN_MS,
  LEASE_TTL_MS,
  MS_PER_MINUTE,
  QuotaError,
  quotaRefusal,
  requireFiniteNonNegative,
  requireQuotaTimestamp,
  utcDayWindow,
  type AccountQuotaPolicy,
  type ActiveScopeCounts,
  type AgentQuotaPolicy,
  type ContainerMinuteIntervalInput,
  type ContainerMinuteRecordResult,
  type LeaseAcquireInput,
  type LeaseIdentity,
  type QuotaLeaseAcquireResult,
  type QuotaLeaseRecord,
  type QuotaLeaseReleaseResult,
  type QuotaLeaseRenewResult,
  type QuotaLeaseSweepResult,
  type QuotaOptions,
  type QuotaRefusal,
  type QuotaScope,
  type TenantContainerMinuteUsageResult,
  type TenantQuotaPolicy,
  type TenantQuotaPolicyInput,
} from "./tenancy-quota-contract"
import {
  ACQUIRE_LEASE_SQL,
  MINUTE_USAGE_SQL,
  POLICY_CONTEXT_SQL,
  RECORD_INTERVAL_SQL,
  RELEASE_DELETE_SQL,
  RELEASE_METER_SQL,
  RENEW_LEASE_SQL,
  SCOPE_COUNTS_SQL,
  SWEEP_DELETE_SQL,
  SWEEP_METER_SQL,
  type QuotaAccountPolicyRow,
  type QuotaAgentPolicyRow,
  type QuotaLeaseRow,
  type QuotaMinuteUsageRow,
  type QuotaPolicyContextRow,
  type QuotaScopeCountsRow,
  type QuotaTenantPolicyRow,
} from "./tenancy-quota-sql"

export * from "./tenancy-quota-contract"

export interface QuotaDatabase extends TenancyDatabase {
  batch(statements: TenancyBoundStatement[]): Promise<readonly unknown[]>
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseNow(options?: QuotaOptions): { ok: true; now: number } | { ok: false; reason: string } {
  try {
    return { ok: true, now: requireQuotaTimestamp(options?.now ?? Date.now()) }
  } catch (error) {
    return { ok: false, reason: failureMessage(error) }
  }
}

function requirePositiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new QuotaError("invalid_policy", `${field} must be a positive integer`)
  }
  return value
}

function optionalLimit(value: unknown, field: string, integer: boolean): number | null {
  if (value === undefined || value === null) return null
  const checked = requireFiniteNonNegative(value, field)
  if (integer && !Number.isSafeInteger(checked)) {
    throw new QuotaError("invalid_policy", `${field} must be a whole number`)
  }
  return checked
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) < 32) return true
  }
  return false
}

function validLeaseID(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 256 && !hasControlCharacter(value)
}

function validateIdentity(input: LeaseIdentity): string | undefined {
  if (!validTenantID(input.tenantID)) return "tenantID is invalid"
  if (!validTenantID(input.agentID)) return "agentID is invalid"
  if (!validLeaseID(input.leaseID)) return "leaseID is invalid"
  return undefined
}

export function normalizeLeaseTTL(value: unknown): number {
  if (value === undefined) return LEASE_TTL_MS
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new QuotaError("invalid_ttl", "ttlMs must be a positive number")
  }
  return Math.min(Math.max(Math.floor(value), LEASE_TTL_MIN_MS), LEASE_TTL_MAX_MS)
}

function rowToLease(row: QuotaLeaseRow): QuotaLeaseRecord {
  return {
    leaseID: row.lease_id,
    tenantID: row.tenant_id,
    agentID: row.agent_id,
    acquiredAt: row.acquired_at,
    renewedAt: row.renewed_at,
    expiresAt: row.expires_at,
    meteredUntil: row.metered_until,
  }
}

function mapTenantPolicy(row: QuotaTenantPolicyRow): TenantQuotaPolicy {
  return {
    tenantID: row.tenant_id,
    maxContainers: row.max_containers,
    containerMinutesDaily: row.container_minutes_daily,
    storageBytes: row.storage_bytes,
    storageObjects: row.storage_objects,
    usageUSDaily: row.usage_usd_daily,
    updatedAt: row.updated_at,
  }
}

export async function getAccountQuotaPolicy(db: QuotaDatabase): Promise<AccountQuotaPolicy | null> {
  const row = await db.prepare(
    "SELECT max_containers, updated_at FROM account_quota_policies WHERE id = 'account'",
  ).bind().first<QuotaAccountPolicyRow>()
  return row ? { maxContainers: row.max_containers, updatedAt: row.updated_at } : null
}

export async function setAccountQuotaPolicy(
  db: QuotaDatabase,
  input: { maxContainers: number },
  options?: QuotaOptions,
): Promise<AccountQuotaPolicy> {
  const maxContainers = requirePositiveInteger(input.maxContainers, "maxContainers")
  const updatedAt = requireQuotaTimestamp(options?.now ?? Date.now(), "invalid_policy")
  await db.prepare(
    `INSERT INTO account_quota_policies (id, max_containers, updated_at)
     VALUES ('account', ?1, ?2)
     ON CONFLICT(id) DO UPDATE SET max_containers = excluded.max_containers, updated_at = excluded.updated_at`,
  ).bind(maxContainers, updatedAt).run()
  return { maxContainers, updatedAt }
}

export async function getTenantQuotaPolicy(
  db: QuotaDatabase,
  tenantID: string,
): Promise<TenantQuotaPolicy | null> {
  if (!validTenantID(tenantID)) return null
  const row = await db.prepare(
    `SELECT tenant_id, max_containers, container_minutes_daily, storage_bytes, storage_objects,
            usage_usd_daily, updated_at
       FROM tenant_quota_policies WHERE tenant_id = ?1`,
  ).bind(tenantID).first<QuotaTenantPolicyRow>()
  return row ? mapTenantPolicy(row) : null
}

export async function setTenantQuotaPolicy(
  db: QuotaDatabase,
  tenantID: string,
  input: TenantQuotaPolicyInput,
  options?: QuotaOptions,
): Promise<TenantQuotaPolicy> {
  if (!validTenantID(tenantID)) {
    throw new QuotaError("invalid_identity", "tenantID is invalid")
  }
  const maxContainers = requirePositiveInteger(input.maxContainers, "maxContainers")
  const minutes = optionalLimit(input.containerMinutesDaily, "containerMinutesDaily", true)
  const bytes = optionalLimit(input.storageBytes, "storageBytes", true)
  const objects = optionalLimit(input.storageObjects, "storageObjects", true)
  const usage = optionalLimit(input.usageUSDaily, "usageUSDaily", false)
  const updatedAt = requireQuotaTimestamp(options?.now ?? Date.now(), "invalid_policy")
  const result = await db.prepare(
    `INSERT INTO tenant_quota_policies
       (tenant_id, max_containers, container_minutes_daily, storage_bytes, storage_objects, usage_usd_daily, updated_at)
     SELECT t.id, ?2, ?3, ?4, ?5, ?6, ?7 FROM tenants t WHERE t.id = ?1
     ON CONFLICT(tenant_id) DO UPDATE SET
       max_containers = excluded.max_containers,
       container_minutes_daily = excluded.container_minutes_daily,
       storage_bytes = excluded.storage_bytes,
       storage_objects = excluded.storage_objects,
       usage_usd_daily = excluded.usage_usd_daily,
       updated_at = excluded.updated_at`,
  ).bind(tenantID, maxContainers, minutes, bytes, objects, usage, updatedAt).run()
  if (changedRows(result) !== 1) {
    throw new QuotaError("tenant_not_found", "tenant does not exist")
  }
  return {
    tenantID, maxContainers, containerMinutesDaily: minutes, storageBytes: bytes,
    storageObjects: objects, usageUSDaily: usage, updatedAt,
  }
}

export async function getAgentQuotaPolicy(
  db: QuotaDatabase,
  tenantID: string,
  agentID: string,
): Promise<AgentQuotaPolicy | null> {
  if (!validTenantID(tenantID) || !validTenantID(agentID)) return null
  const row = await db.prepare(
    `SELECT tenant_id, agent_id, max_containers, updated_at
       FROM agent_quota_policies WHERE tenant_id = ?1 AND agent_id = ?2`,
  ).bind(tenantID, agentID).first<QuotaAgentPolicyRow>()
  return row ? {
    tenantID: row.tenant_id,
    agentID: row.agent_id,
    maxContainers: row.max_containers,
    updatedAt: row.updated_at,
  } : null
}

export async function setAgentQuotaPolicy(
  db: QuotaDatabase,
  input: { tenantID: string; agentID: string; maxContainers: number },
  options?: QuotaOptions,
): Promise<AgentQuotaPolicy> {
  if (!validTenantID(input.tenantID) || !validTenantID(input.agentID)) {
    throw new QuotaError("invalid_identity", "tenantID or agentID is invalid")
  }
  const maxContainers = requirePositiveInteger(input.maxContainers, "maxContainers")
  const updatedAt = requireQuotaTimestamp(options?.now ?? Date.now(), "invalid_policy")
  const result = await db.prepare(
    `INSERT INTO agent_quota_policies (agent_id, tenant_id, max_containers, updated_at)
     SELECT a.id, a.tenant_id, ?3, ?4 FROM agents a WHERE a.id = ?1 AND a.tenant_id = ?2
     ON CONFLICT(agent_id) DO UPDATE SET
       tenant_id = excluded.tenant_id,
       max_containers = excluded.max_containers,
       updated_at = excluded.updated_at`,
  ).bind(input.agentID, input.tenantID, maxContainers, updatedAt).run()
  if (changedRows(result) !== 1) {
    throw new QuotaError("agent_not_found", "agent does not belong to tenant")
  }
  return { tenantID: input.tenantID, agentID: input.agentID, maxContainers, updatedAt }
}

async function readLeaseRow(db: QuotaDatabase, leaseID: string): Promise<QuotaLeaseRow | null> {
  return db.prepare(
    `SELECT lease_id, tenant_id, agent_id, acquired_at, renewed_at, expires_at, metered_until
       FROM quota_leases WHERE lease_id = ?1`,
  ).bind(leaseID).first<QuotaLeaseRow>()
}

async function readActiveCounts(
  db: QuotaDatabase,
  identity: LeaseIdentity,
  now: number,
): Promise<ActiveScopeCounts> {
  const row = await db.prepare(SCOPE_COUNTS_SQL)
    .bind(identity.tenantID, identity.agentID, now)
    .first<QuotaScopeCountsRow>()
  if (!row) throw new Error("quota scope counts are unavailable")
  return { agent: row.agent_used, tenant: row.tenant_used, account: row.account_used }
}

function projectedOwnIntervalMs(row: QuotaLeaseRow | null, identity: LeaseIdentity, now: number): number {
  if (!row || row.tenant_id !== identity.tenantID || row.agent_id !== identity.agentID) return 0
  return Math.max(0, Math.min(now, row.expires_at) - row.metered_until)
}

export function containerRefusal(
  scope: QuotaScope,
  used: number,
  max: number,
  retryAtMs: number | null,
): QuotaRefusal {
  return quotaRefusal({
    limit: "containers", scope, used, max,
    ...(retryAtMs !== null ? { retryAt: new Date(retryAtMs).toISOString() } : {}),
  })
}

type Diagnosed =
  | { kind: "refused"; refusal: QuotaRefusal }
  | { kind: "conflict" }
  | { kind: "unavailable"; reason: string }
  | { kind: "clear" }

interface ConcurrencyCaps {
  agent: number | null
  tenant: number
  account: number
}

function explicitAgentCap(agentCap: number | null, tenantCap: number): number | null {
  return agentCap !== null && agentCap <= tenantCap ? agentCap : null
}

function diagnoseConcurrency(
  caps: ConcurrencyCaps,
  counts: QuotaScopeCountsRow,
): Diagnosed | undefined {
  if (caps.agent !== null && counts.agent_used >= caps.agent) {
    return {
      kind: "refused",
      refusal: containerRefusal("agent", counts.agent_used, caps.agent, counts.agent_retry),
    }
  }
  if (counts.tenant_used >= caps.tenant) {
    return {
      kind: "refused",
      refusal: containerRefusal("tenant", counts.tenant_used, caps.tenant, counts.tenant_retry),
    }
  }
  if (counts.account_used >= caps.account) {
    return {
      kind: "refused",
      refusal: containerRefusal("account", counts.account_used, caps.account, counts.account_retry),
    }
  }
  return undefined
}

interface MinuteDiagnosisInput {
  minuteLimit: number
  minuteUsedMs: number
  identity: LeaseIdentity
  existing: QuotaLeaseRow | null
  now: number
}

function diagnoseMinutes(input: MinuteDiagnosisInput): Diagnosed | undefined {
  const { minuteLimit, minuteUsedMs, identity, existing, now } = input
  const totalMs = minuteUsedMs + projectedOwnIntervalMs(existing, identity, now)
  if (totalMs < minuteLimit * MS_PER_MINUTE) return undefined
  const window = utcDayWindow(now)
  return {
    kind: "refused",
    refusal: quotaRefusal({
      limit: "container_minutes", scope: "tenant", used: totalMs / MS_PER_MINUTE, max: minuteLimit,
      retryAt: new Date(window.endMs).toISOString(),
    }),
  }
}

interface DiagnoseInput {
  context: QuotaPolicyContextRow
  counts: QuotaScopeCountsRow
  minuteUsedMs: number
  identity: LeaseIdentity
  existing: QuotaLeaseRow | null
  now: number
}

function diagnoseRefusal(input: DiagnoseInput): Diagnosed {
  const { context, counts, identity, existing, now } = input
  if (existing && (existing.tenant_id !== identity.tenantID || existing.agent_id !== identity.agentID)) {
    return { kind: "conflict" }
  }
  const tenantCap = context.tenant_cap
  const accountCap = context.account_cap
  if (tenantCap === null || accountCap === null) {
    return { kind: "unavailable", reason: "quota policy is not configured" }
  }
  const concurrency = diagnoseConcurrency({
    agent: explicitAgentCap(context.agent_cap, tenantCap),
    tenant: tenantCap,
    account: accountCap,
  }, counts)
  if (concurrency) return concurrency
  if (context.container_minutes_daily === null) return { kind: "clear" }
  return diagnoseMinutes({
    minuteLimit: context.container_minutes_daily,
    minuteUsedMs: input.minuteUsedMs,
    identity,
    existing,
    now,
  }) ?? { kind: "clear" }
}

async function diagnoseStatementFailure(
  db: QuotaDatabase,
  identity: LeaseIdentity,
  now: number,
): Promise<Diagnosed> {
  const context = await db.prepare(POLICY_CONTEXT_SQL)
    .bind(identity.tenantID, identity.agentID)
    .first<QuotaPolicyContextRow>()
  if (!context) return { kind: "unavailable", reason: "tenant or agent is not registered" }
  const existing = await readLeaseRow(db, identity.leaseID)
  if (existing && (existing.tenant_id !== identity.tenantID || existing.agent_id !== identity.agentID)) {
    return { kind: "conflict" }
  }
  const counts = await db.prepare(SCOPE_COUNTS_SQL)
    .bind(identity.tenantID, identity.agentID, now)
    .first<QuotaScopeCountsRow>()
  if (!counts) return { kind: "unavailable", reason: "quota scope counts are unavailable" }
  const window = utcDayWindow(now)
  const minuteRow = await db.prepare(MINUTE_USAGE_SQL)
    .bind(identity.tenantID, window.startMs, window.endMs)
    .first<QuotaMinuteUsageRow>()
  const minuteUsedMs = minuteRow?.used_ms ?? 0
  return diagnoseRefusal({ context, counts, minuteUsedMs, identity, existing, now })
}

interface LeaseDecisionInput {
  db: QuotaDatabase
  identity: LeaseIdentity
  now: number
  expiresAt: number
  sql: string
  existing: QuotaLeaseRow | null
}

interface LeaseDecisionResult {
  changes: number
  refreshed: boolean
}

async function leaseDecision(input: LeaseDecisionInput): Promise<LeaseDecisionResult> {
  const { db, identity, now, expiresAt, sql, existing } = input
  const window = utcDayWindow(now)
  const result = await db.prepare(sql).bind(
    identity.leaseID, identity.tenantID, identity.agentID,
    now, expiresAt, window.startMs, window.endMs,
  ).run()
  const refreshed = Boolean(existing && existing.tenant_id === identity.tenantID &&
    existing.agent_id === identity.agentID && existing.expires_at > now)
  return { changes: changedRows(result), refreshed }
}

async function readLeaseOrThrow(db: QuotaDatabase, leaseID: string): Promise<QuotaLeaseRecord> {
  const row = await readLeaseRow(db, leaseID)
  if (!row) throw new Error("lease disappeared after mutation")
  return rowToLease(row)
}

function parseLeaseRequest(
  input: LeaseAcquireInput,
  options?: QuotaOptions,
): { ok: true; ttlMs: number; now: number } | { ok: false; reason: string } {
  const invalid = validateIdentity(input)
  if (invalid) return { ok: false, reason: invalid }
  const parsedNow = parseNow(options)
  if (!parsedNow.ok) return parsedNow
  try {
    return { ok: true, ttlMs: normalizeLeaseTTL(input.ttlMs), now: parsedNow.now }
  } catch (error) {
    return { ok: false, reason: failureMessage(error) }
  }
}

type LeaseOperationResult =
  | { kind: "granted"; lease: QuotaLeaseRecord; refreshed: boolean; active: ActiveScopeCounts }
  | { kind: "refused"; refusal: QuotaRefusal }
  | { kind: "conflict" }
  | { kind: "not_found" }
  | { kind: "invalid"; reason: string }
  | { kind: "unavailable"; reason: string }

function isOwnedActiveLease(existing: QuotaLeaseRow | null, input: LeaseIdentity, now: number): boolean {
  return Boolean(existing && existing.tenant_id === input.tenantID &&
    existing.agent_id === input.agentID && existing.expires_at > now)
}

interface LeaseMutationInput {
  db: QuotaDatabase
  input: LeaseAcquireInput
  now: number
  expiresAt: number
  mode: "acquire" | "renew"
}

async function diagnoseFailedMutation(
  input: LeaseMutationInput,
): Promise<LeaseOperationResult> {
  const diagnosed = await diagnoseStatementFailure(input.db, input.input, input.now)
  if (diagnosed.kind === "clear") {
    return { kind: "unavailable", reason: "quota decision could not be confirmed" }
  }
  if (diagnosed.kind === "conflict" && input.mode === "renew") return { kind: "not_found" }
  return diagnosed
}

async function runLeaseMutation(request: LeaseMutationInput): Promise<LeaseOperationResult> {
  const { db, input, now, expiresAt, mode } = request
  const existing = await readLeaseRow(db, input.leaseID)
  if (mode === "renew" && !isOwnedActiveLease(existing, input, now)) return { kind: "not_found" }
  const decision = await leaseDecision({
    db, identity: input, now, expiresAt,
    sql: mode === "acquire" ? ACQUIRE_LEASE_SQL : RENEW_LEASE_SQL, existing,
  })
  if (decision.changes < 1) return diagnoseFailedMutation(request)
  const [lease, active] = await Promise.all([
    readLeaseOrThrow(db, input.leaseID),
    readActiveCounts(db, input, now),
  ])
  return { kind: "granted", lease, refreshed: decision.refreshed, active }
}

async function leaseOperation(
  db: QuotaDatabase,
  input: LeaseAcquireInput,
  options: QuotaOptions | undefined,
  mode: "acquire" | "renew",
): Promise<LeaseOperationResult> {
  const request = parseLeaseRequest(input, options)
  if (!request.ok) return { kind: "invalid", reason: request.reason }
  try {
    return await runLeaseMutation({
      db, input, now: request.now, expiresAt: request.now + request.ttlMs, mode,
    })
  } catch (error) {
    return { kind: "unavailable", reason: failureMessage(error) }
  }
}

export async function acquireQuotaLease(
  db: QuotaDatabase,
  input: LeaseAcquireInput,
  options?: QuotaOptions,
): Promise<QuotaLeaseAcquireResult> {
  const result = await leaseOperation(db, input, options, "acquire")
  if (result.kind === "not_found") return { kind: "unavailable", reason: "lease not found" }
  return result
}

export async function renewQuotaLease(
  db: QuotaDatabase,
  input: LeaseAcquireInput,
  options?: QuotaOptions,
): Promise<QuotaLeaseRenewResult> {
  const result = await leaseOperation(db, input, options, "renew")
  if (result.kind === "granted") return { kind: "renewed", lease: result.lease, active: result.active }
  if (result.kind === "conflict") return { kind: "not_found" }
  return result
}

export async function activePinnedQuotaLease(
  db: QuotaDatabase, identity: LeaseIdentity, pin: Pick<QuotaLeaseRecord, "acquiredAt" | "renewedAt" | "expiresAt">,
  now = Date.now(),
) {
  const existing = await readLeaseRow(db, identity.leaseID)
  return !!existing && isOwnedActiveLease(existing, identity, now) && existing.acquired_at === pin.acquiredAt &&
    existing.renewed_at === pin.renewedAt && existing.expires_at === pin.expiresAt
}

/** Compare the original lease inside the existing quota decision. No insert or refresh of a replacement. */
export async function renewPinnedQuotaLease(
  db: QuotaDatabase, identity: LeaseIdentity,
  pin: Pick<QuotaLeaseRecord, "acquiredAt" | "renewedAt" | "expiresAt">, now: number,
) {
  const parsed = parseLeaseRequest(identity, { now })
  if (!parsed.ok) return { kind: "unavailable" } as const
  const window = utcDayWindow(now)
  const expiresAt = now + parsed.ttlMs
  try {
    const row = await db.prepare(`${RENEW_LEASE_SQL}
      AND acquired_at = ?8 AND renewed_at = ?9 AND expires_at = ?10
      RETURNING renewed_at, expires_at`).bind(
      identity.leaseID, identity.tenantID, identity.agentID, now, expiresAt,
      window.startMs, window.endMs, pin.acquiredAt, pin.renewedAt, pin.expiresAt,
    ).first<Pick<QuotaLeaseRow, "renewed_at" | "expires_at">>()
    if (row) return { kind: "renewed", renewedAt: row.renewed_at, expiresAt: row.expires_at } as const
    if (!await activePinnedQuotaLease(db, identity, pin, now)) return { kind: "not_found" } as const
    const denial = await diagnoseStatementFailure(db, identity, now)
    return denial.kind === "refused" ? denial : { kind: "unavailable" } as const
  } catch {
    return { kind: "unknown" } as const
  }
}

export async function releaseQuotaLease(
  db: QuotaDatabase,
  input: LeaseIdentity,
  options?: QuotaOptions,
): Promise<QuotaLeaseReleaseResult> {
  const invalid = validateIdentity(input)
  if (invalid) return { kind: "invalid", reason: invalid }
  const parsedNow = parseNow(options)
  if (!parsedNow.ok) return { kind: "invalid", reason: parsedNow.reason }
  try {
    const meter = db.prepare(RELEASE_METER_SQL).bind(input.leaseID, input.tenantID, input.agentID, parsedNow.now)
    const remove = db.prepare(RELEASE_DELETE_SQL).bind(input.leaseID, input.tenantID, input.agentID)
    const results = await db.batch([meter, remove])
    return { kind: "released", released: changedRows(results[1]) === 1 }
  } catch (error) {
    return { kind: "unavailable", reason: failureMessage(error) }
  }
}

export async function sweepExpiredQuotaLeases(
  db: QuotaDatabase,
  options?: QuotaOptions,
): Promise<QuotaLeaseSweepResult> {
  const parsedNow = parseNow(options)
  if (!parsedNow.ok) return { kind: "invalid", reason: parsedNow.reason }
  try {
    const meter = db.prepare(SWEEP_METER_SQL).bind(parsedNow.now)
    const remove = db.prepare(SWEEP_DELETE_SQL).bind(parsedNow.now)
    const results = await db.batch([meter, remove])
    return { kind: "ok", expired: changedRows(results[1]) }
  } catch (error) {
    return { kind: "unavailable", reason: failureMessage(error) }
  }
}

function intervalIdentity(leaseID: string, startedAt: number, endedAt: number): string {
  return `${leaseID}:${startedAt}:${endedAt}`
}

export async function recordContainerMinuteInterval(
  db: QuotaDatabase,
  input: ContainerMinuteIntervalInput,
): Promise<ContainerMinuteRecordResult> {
  const invalid = validateIdentity(input)
  if (invalid) return { kind: "invalid", reason: invalid }
  const { startedAt, endedAt } = input
  if (!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(endedAt) ||
    startedAt < 0 || endedAt <= startedAt) {
    return { kind: "invalid", reason: "interval must have nonnegative integer bounds with endedAt > startedAt" }
  }
  let recordedAt: number
  try {
    recordedAt = requireQuotaTimestamp(input.recordedAt ?? Date.now())
  } catch (error) {
    return { kind: "invalid", reason: failureMessage(error) }
  }
  const intervalID = intervalIdentity(input.leaseID, startedAt, endedAt)
  try {
    const result = await db.prepare(RECORD_INTERVAL_SQL).bind(
      intervalID, input.leaseID, input.agentID, startedAt, endedAt, endedAt - startedAt, recordedAt, input.tenantID,
    ).run()
    return { kind: "recorded", recorded: changedRows(result) === 1, intervalID }
  } catch (error) {
    return { kind: "unavailable", reason: failureMessage(error) }
  }
}

export async function getTenantContainerMinuteUsage(
  db: QuotaDatabase,
  tenantID: string,
  options?: QuotaOptions,
): Promise<TenantContainerMinuteUsageResult> {
  if (!validTenantID(tenantID)) return { kind: "invalid", reason: "tenantID is invalid" }
  const parsedNow = parseNow(options)
  if (!parsedNow.ok) return { kind: "invalid", reason: parsedNow.reason }
  try {
    const window = utcDayWindow(parsedNow.now)
    const [row, policy] = await Promise.all([
      db.prepare(MINUTE_USAGE_SQL).bind(tenantID, window.startMs, window.endMs).first<QuotaMinuteUsageRow>(),
      getTenantQuotaPolicy(db, tenantID),
    ])
    const usedMs = row?.used_ms ?? 0
    return {
      kind: "ok",
      usage: {
        tenantID, day: window.day, usedMs,
        usedMinutes: usedMs / MS_PER_MINUTE,
        limitMinutes: policy?.containerMinutesDaily ?? null,
      },
    }
  } catch (error) {
    return { kind: "unavailable", reason: failureMessage(error) }
  }
}
