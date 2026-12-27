/**
 * Scheduled alert orchestration.
 *
 * The check aggregates every source tenancy says to read, runs the totals
 * through the Settings DO's mark-deduplicated rules, and escalates a partial
 * read once instead of folding the unreadable source into zeroes. Keeping it
 * out of the Worker entry point makes the cron path testable and the route
 * table readable.
 *
 * Metric/event/path constants, source-failure and partial log descriptors,
 * the /alerts/check request plan, the source-failure escalation high-water
 * gate and the failed-escalation log descriptor live in
 * blood/backend/alert_scheduling.blood.
 */

import type { Alert } from "./alerts"
import { collectAlertSources, type AlertSources } from "./alert-aggregation"
import { postAlert } from "./alert-delivery"
import { alertSchedulingBackend as backend } from "./blood/api-alert-scheduling"
import type { Env } from "./env"
import { logEvent } from "./log"
import { settingsDo } from "./worker-routes"
import { sweepExpiredQuotaLeases } from "./tenancy-quota"
import { asQuotaDatabase } from "./tenancy-quota-integration"
import { getQuotaLeaseOverview } from "./tenancy-quota-leases"

const ALERT_SCHEDULING = backend.alertSchedulingConstants()

/**
 * Escalate a partial alert read once per new high-water mark. The counter is
 * reserved before the alert is posted, so a retry or the next cron run does
 * not repeat the same escalation.
 */
async function escalateSourceFailures(env: Env, sources: AlertSources, needed: boolean): Promise<void> {
  if (!needed) return
  const metricsRes = await settingsDo(env, ALERT_SCHEDULING.metricsPath)
  const metricsBody: unknown = await metricsRes.json().catch(() => ({}))
  const plan = backend.alertSchedulingEscalationPlan({ failures: sources.failures, metrics: metricsBody })
  if (!plan.post) return
  if (plan.reserve) await settingsDo(env, plan.reserve.path, plan.reserve.body)
  try {
    if (plan.alert) await postAlert(env, plan.alert)
  } catch {
    // The counter is already reserved, so a retry will not repost: leave a
    // trace and keep the rest of the check healthy rather than failing it.
    const entry = backend.alertSchedulingEscalationFailureLog({
      failed: plan.failed,
      error: "",
    })
    logEvent(entry.event, { failed: plan.failed })
  }
}

async function quotaLeases(env: Env): Promise<{ cap: number; active: unknown[] }> {
  const db = asQuotaDatabase(env.TENANCY)
  if (!db) return { cap: 0, active: [] }
  await sweepExpiredQuotaLeases(db).catch(() => undefined)
  const result = await getQuotaLeaseOverview(db).catch(() => undefined)
  if (!result || result.kind !== "ok") return { cap: 0, active: [] }
  // Blood counts array entries. Keep lease and tenant identifiers out of the request.
  return { cap: result.overview.cap, active: result.overview.active.map(() => null) }
}

/**
 * Compare today's counters and spend against the last reported values.
 *
 * The aggregate comes from every source tenancy says to read; a failed source
 * is logged and escalated, never folded into zeroes. Marks for the thresholds
 * and the tenant-level budget stay in the Settings DO, so a retry of the same
 * aggregate posts nothing new.
 */
export async function checkAlerts(env: Env): Promise<Response> {
  const [sources, leases] = await Promise.all([
    collectAlertSources(env),
    quotaLeases(env),
  ])
  const sourceLogs = backend.alertSchedulingSourceLogs({ sources })
  for (const entry of sourceLogs.logs) {
    const { error: _error, ...fields } = entry.fields
    logEvent(entry.event, fields)
  }
  const request = backend.alertSchedulingCheckRequest({ sources, leases })
  const checked = await settingsDo(env, request.path, request.body)
  const body = (await checked.json()) as { date: string; alerts: Alert[] }
  // Independent posts: no alert waits on another, so dispatch together.
  await Promise.all(body.alerts.map((alert) => postAlert(env, alert)))
  // Escalate after the threshold alerts: those are already mark-deduplicated.
  await escalateSourceFailures(env, sources, sourceLogs.escalationRead)
  return Response.json(body)
}
