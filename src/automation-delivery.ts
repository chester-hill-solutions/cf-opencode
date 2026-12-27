/**
 * Automation Slack delivery text and reason advice. The advice table,
 * formatting and bounding run in blood/backend/automation_delivery.blood.
 */
import { policyBackend as backend } from "./blood/api-policy"
import type { AutomationRun } from "./workspace-automation"

/** Why a run (or its Slack delivery) did not produce a visible result, and the next authorized step. */
export const automationReasonAdvice: Record<string, { reason: string; next: string }> = Object.fromEntries(
  backend.automationReasonAdvice().map((entry) => [entry.key, { reason: entry.reason, next: entry.next }]),
)

export function automationReasonText(reason: string | undefined): string {
  return backend.automationReasonText(reason)
}

/** One bounded Slack notice per saved-rule receipt; Work remains the retained record. */
export function formatAutomationSlackDelivery(run: AutomationRun, resultText?: string): string {
  return backend.formatAutomationSlackDelivery(run, resultText)
}
