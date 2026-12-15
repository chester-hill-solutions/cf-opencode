/**
 * Scheduled alert orchestration.
 *
 * The check aggregates every source tenancy says to read, runs the totals
 * through the Settings DO's mark-deduplicated rules, and escalates a partial
 * read once instead of folding the unreadable source into zeroes. Keeping it
 * out of the Worker entry point makes the cron path testable and the route
 * table readable.
 */

import type { Alert } from "./alerts"
import { collectAlertSources, type AlertSources } from "./alert-aggregation"
import { postAlert } from "./alert-delivery"
import type { Env } from "./env"
import { logEvent } from "./log"
import { settingsDo } from "./worker-routes"
import { sweepExpiredQuotaLeases } from "./tenancy-quota"
import { asQuotaDatabase } from "./tenancy-quota-integration"
import { getQuotaLeaseOverview } from "./tenancy-quota-leases"

/**
 * Daily high-water counter for unreadable alert sources. Alert marks are
 * written only by the Settings DO's own alert rules, so the failure is
 * recorded in the same DO's counter store instead: it shares the mark
 * lifecycle (UTC day key, pruned with the marks) and is readable from
 * /api/metrics while it lasts.
 */
const SOURCE_FAILURE_METRIC = "alert.source.failed"

/**
 * Escalate a partial alert read once per new high-water mark. The counter is
 * reserved before the alert is posted, so a retry or the next cron run does
 * not repeat the same escalation.
 */
async function escalateSourceFailures(env: Env, sources: AlertSources): Promise<void> {
  const failed = sources.failures.length
  if (failed === 0) return
  const metricsRes = await settingsDo(env, "/metrics")
  const metricsBody = (await metricsRes.json().catch(() => ({}))) as { metrics?: Record<string, number> }
  const reported = metricsBody.metrics?.[SOURCE_FAILURE_METRIC] ?? 0
  if (failed <= reported) return
  await settingsDo(env, "/metrics", { name: SOURCE_FAILURE_METRIC, value: failed - reported })
  const names = sources.failures.map((failure) => failure.settings).join(", ")
  try {
    await postAlert(env, {
      name: SOURCE_FAILURE_METRIC,
      message: `${failed} alert source${failed === 1 ? "" : "s"} unreadable (${names}); the readable sources were still evaluated`,
      value: failed,
      severity: "escalation",
    })
  } catch {
    // The counter is already reserved, so a retry will not repost: leave a
    // trace and keep the rest of the check healthy rather than failing it.
    logEvent("alert.source.escalation_failed", {
      name: SOURCE_FAILURE_METRIC,
      failed,
    })
  }
}

/**
 * Compare today's counters and spend against the last reported values.
 *
 * The aggregate comes from every source tenancy says to read; a failed source
 * is logged and escalated, never folded into zeroes. Marks for the thresholds
 * and the tenant-level budget stay in the Settings DO, so a retry of the same
 * aggregate posts nothing new.
 */
async function quotaLeaseCounts(env: Env): Promise<{ cap: number; active: number }> {
  const db = asQuotaDatabase(env.TENANCY)
  if (!db) return { cap: 0, active: 0 }
  await sweepExpiredQuotaLeases(db).catch(() => undefined)
  const result = await getQuotaLeaseOverview(db).catch(() => undefined)
  if (!result || result.kind !== "ok") return { cap: 0, active: 0 }
  return { cap: result.overview.cap, active: result.overview.active.length }
}

export async function checkAlerts(env: Env): Promise<Response> {
  const [sources, leases] = await Promise.all([
    collectAlertSources(env),
    quotaLeaseCounts(env),
  ])
  for (const failure of sources.failures) {
    logEvent("alert.source.failed", {
      settings: failure.settings,
      tenantID: failure.agent.tenantID,
      agentID: failure.agent.agentID,
    })
  }
  if (sources.failures.length > 0) {
    logEvent("alert.sources.partial", {
      readable: sources.sources.length,
      failed: sources.failures.length,
      rejected: sources.rejectedAgents,
      residual: sources.residual.length,
    })
  }
  const checked = await settingsDo(env, "/alerts/check", {
    metrics: sources.metrics,
    spendUSD: sources.spendUSD,
    budgetUSD: sources.budgetUSD,
    leases,
  })
  const body = (await checked.json()) as { date: string; alerts: Alert[] }
  // Independent posts: no alert waits on another, so dispatch together.
  await Promise.all(body.alerts.map((alert) => postAlert(env, alert)))
  // Escalate after the threshold alerts: those are already mark-deduplicated.
  await escalateSourceFailures(env, sources)
  return Response.json(body)
}
