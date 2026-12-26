import { utcDayWindow } from "../../src/tenancy-quota-contract"
import {
  all, asRecord, at, numberField, or, resolveSeams, waitForPoll,
  type SuiteContext,
} from "./runner"
import type { HttpResult } from "./http"

/** Model token that forces the durable queue receipt path instead of immediate admission. */
export const QUEUED_MODEL = "opencode/deepseek-v4.1-flash"

export const DEPLOYED_FAULT_RESIDUAL =
  "deployed staging has no approved fault-injection seam; no production backdoor was added. " +
  "The behavior is covered offline by scripts/g1-qualification/fake-extensions.ts and product tests " +
  "(test/quota-lease-stop.test.ts, test/quota-integration.test.ts)."

export function today(): string {
  return new Date().toISOString().slice(0, 10)
}

export function checkKey(ctx: SuiteContext, suffix: string): string {
  return `g1q-${ctx.runID}-${suffix}`
}

export async function insertUsage(ctx: SuiteContext, input: {
  tenantID: string; agentID: string; actualUSD: number; unknown?: boolean; sources?: string[]
}): Promise<void> {
  await ctx.db.prepare(
    `INSERT INTO quota_usage_daily (tenant_id, agent_id, day, actual_usd, unknown, unknown_sources, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(tenant_id, agent_id, day) DO UPDATE SET actual_usd = excluded.actual_usd,
       unknown = excluded.unknown, unknown_sources = excluded.unknown_sources, updated_at = excluded.updated_at`,
  ).bind(
    input.tenantID, input.agentID, today(), input.actualUSD, input.unknown === true ? 1 : 0,
    input.sources ? JSON.stringify(input.sources) : null, Date.now(),
  ).run()
}

export async function insertInterval(ctx: SuiteContext, input: {
  id: string; tenantID: string; agentID: string; minutes: number; endedAt?: number
}): Promise<void> {
  // Daily projections clip at UTC midnight. Seed a full synthetic interval
  // in today's window even when fewer than two minutes have elapsed.
  const now = Date.now()
  const duration = input.minutes * 60_000
  const end = input.endedAt ?? Math.max(now, utcDayWindow(now).startMs + duration)
  const start = end - duration
  await ctx.db.prepare(
    `INSERT INTO container_minute_intervals
       (interval_id, lease_id, tenant_id, agent_id, started_at, ended_at, duration_ms, recorded_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT(interval_id) DO UPDATE SET started_at = excluded.started_at,
       ended_at = excluded.ended_at, duration_ms = excluded.duration_ms, recorded_at = excluded.recorded_at`,
  ).bind(input.id, "lease-" + input.id, input.tenantID, input.agentID, start, end, end - start, end).run()
}

export async function insertStorageObject(ctx: SuiteContext, input: {
  key: string; tenantID: string; agentID: string; bytes: number
}): Promise<void> {
  await ctx.db.prepare(
    `INSERT INTO quota_storage_objects (object_key, tenant_id, agent_id, bytes, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(object_key) DO UPDATE SET tenant_id = excluded.tenant_id,
       agent_id = excluded.agent_id, bytes = excluded.bytes, updated_at = excluded.updated_at`,
  ).bind(input.key, input.tenantID, input.agentID, input.bytes, Date.now()).run()
}

export interface LimitsView {
  containers?: Record<string, unknown>
  container_minutes?: Record<string, unknown>
  storage?: Record<string, unknown>
  usage_usd?: Record<string, unknown>
}

function limitsFrom(result: HttpResult): LimitsView | undefined {
  return asRecord(at(result.json, "limits")) as LimitsView | undefined
}

export async function readLimits(ctx: SuiteContext, tenantID: string, agentID: string): Promise<{
  result: HttpResult; limits?: LimitsView
}> {
  const result = await ctx.client.get(`/api/limits?tenantID=${tenantID}&agentID=${agentID}`, { token: ctx.operatorToken })
  return { result, ...(limitsFrom(result) ? { limits: limitsFrom(result) } : {}) }
}

/** Poll the product projection so seeded D1 facts are visible before probing admission. */
export async function waitForLimits(ctx: SuiteContext, tenantID: string, agentID: string,
  predicate: (limits: LimitsView) => boolean): Promise<{ ok: boolean; limits?: LimitsView; polls: number; status?: number }> {
  const seams = resolveSeams(ctx)
  const poll = await waitForPoll(seams, 10_000, 250, async () => {
    const current = await readLimits(ctx, tenantID, agentID)
    return { done: current.limits !== undefined && predicate(current.limits), value: current }
  })
  return {
    ok: poll.done, polls: poll.polls,
    ...(poll.value?.limits ? { limits: poll.value.limits } : {}),
    ...(poll.value?.result.status !== undefined ? { status: poll.value.result.status } : {}),
  }
}

export async function readMetrics(ctx: SuiteContext): Promise<Record<string, number>> {
  const result = await ctx.client.get("/api/metrics", { token: ctx.operatorToken })
  return asRecord(at(result.json, "metrics")) as Record<string, number> ?? {}
}

/** Re-apply a disposable-staging seed once if its projection is briefly invisible. */
export async function ensureLimits(input: {
  ctx: SuiteContext; tenantID: string; agentID: string
  predicate: (limits: LimitsView) => boolean; apply: () => Promise<void>
}): Promise<{ ok: boolean; limits?: LimitsView; polls: number; status?: number }> {
  await input.apply()
  let projection = await waitForLimits(input.ctx, input.tenantID, input.agentID, input.predicate)
  if (!projection.ok) {
    await input.apply()
    projection = await waitForLimits(input.ctx, input.tenantID, input.agentID, input.predicate)
  }
  return projection
}

export async function waitForMetric(ctx: SuiteContext, name: string, minimum: number,
  maxWaitMs = 10_000): Promise<{ matched: boolean; metrics: Record<string, number>; polls: number }> {
  const seams = resolveSeams(ctx)
  let metrics: Record<string, number> = {}
  const poll = await waitForPoll(seams, maxWaitMs, 250, async () => {
    metrics = await readMetrics(ctx)
    const matched = or(numberField(metrics, name), 0) >= minimum
    return { done: matched, value: matched }
  })
  return { matched: poll.done, metrics, polls: poll.polls }
}

export function storageLimitsMatch(limits: LimitsView, expected: {
  usedBytes?: number; limitBytes?: number | null; usedObjects?: number; limitObjects?: number | null
}): boolean {
  const storage = asRecord(limits.storage)
  if (!storage) return false
  const matches = (field: string, value: number | null | undefined) => value === undefined || storage[field] === value
  return matches("usedBytes", expected.usedBytes) && matches("limitBytes", expected.limitBytes) &&
    matches("usedObjects", expected.usedObjects) && matches("limitObjects", expected.limitObjects)
}

export function minutesLimitsMatch(limits: LimitsView, expected: {
  usedMs?: number; limitMinutes?: number | null
}): boolean {
  const minutes = asRecord(limits.container_minutes)
  if (!minutes) return false
  return all(
    expected.usedMs === undefined || minutes.usedMs === expected.usedMs,
    expected.limitMinutes === undefined || minutes.limitMinutes === expected.limitMinutes,
  )
}

export function usageLimitsMatch(limits: LimitsView, expected: {
  actualUSD?: number; limitUSD?: number | null; reservedUSD?: number; unknown?: boolean
}): boolean {
  const usage = asRecord(limits.usage_usd)
  if (!usage) return false
  return all(
    expected.actualUSD === undefined || usage.actualUSD === expected.actualUSD,
    expected.limitUSD === undefined || usage.limitUSD === expected.limitUSD,
    expected.reservedUSD === undefined || usage.reservedUSD === expected.reservedUSD,
    expected.unknown === undefined || usage.unknown === expected.unknown,
  )
}

