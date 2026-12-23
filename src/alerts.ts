/**
 * Alert rules, kept pure so the scheduled check is testable without a DO.
 * Counter growth, the 80% budget threshold and severity routing run in
 * blood/backend/alerts.blood.
 */
import { backend } from "./blood/backend"

export interface AlertInput {
  metrics: Record<string, number>
  spendUSD: number
  budgetUSD: number
  leases: { cap: number; active: number }
  /** Highest counter (or spend) already alerted today, by alert name. */
  marks: Record<string, number>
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

export function evaluateAlerts(input: AlertInput): Alert[] {
  return backend.evaluateAlerts(input)
}
