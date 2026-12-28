/**
 * Alert rules, kept pure so the scheduled check is testable without a DO.
 * Blood evaluates the original counters and budget. Quota counters follow
 * the original counters and precede the budget notice.
 */
import { policyBackend as backend } from "./blood/api-policy"

export interface AlertInput {
  metrics?: Record<string, number>
  spendUSD?: number
  budgetUSD?: number
  leases?: { cap: number; active: number }
  /** Highest counter (or spend) already alerted today, by alert name. */
  marks?: Record<string, number>
}

export interface Alert {
  name: string
  message: string
  value: number
  /**
   * Human-needed signals go to the escalation channel only; everything else is
   * a notice for the routine channel.
   */
  severity: "escalation" | "notice"
}

const QUOTA_COUNTERS: Array<[string, string, Alert["severity"]]> = [
  ["quota.rejected", "Quota/capacity refusals", "notice"],
  ["quota.blocked", "Queued work blocked by quota", "notice"],
  ["quota.stopped", "Containers stopped by quota", "escalation"],
  ["quota.storage_rejected", "Storage quota refusals", "escalation"],
  ["quota.unavailable", "Quota authority unavailable", "escalation"],
  ["quota.lease.stop_failed", "Quota stop could not be confirmed", "escalation"],
]

export function evaluateAlerts(input: AlertInput): Alert[] {
  const alerts = backend.evaluateAlerts(input)
  const budget = alerts.at(-1)?.name === "budget" ? alerts.pop() : undefined
  for (const [name, label, severity] of QUOTA_COUNTERS) {
    const value = input.metrics?.[name] ?? 0
    if (value > (input.marks?.[name] ?? 0)) {
      alerts.push({ name, message: `${label}: ${value} today`, value, severity })
    }
  }
  if (budget) alerts.push(budget)
  return alerts
}
