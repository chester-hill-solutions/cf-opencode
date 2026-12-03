import type { Alert } from "./alerts"
import type { Env } from "./env"
import { conversationStub } from "./worker-routes"

/**
 * Failed-run watcher. A failed run is not just a Slack notice: it spins up an
 * investigation conversation inside Aboiteau itself. The investigator reads
 * the failed turn's state, names the cause, and proposes the smallest safe fix;
 * it never re-triggers runs, deploys, or mutates anything.
 */
export const FAILED_RUN_ALERTS = new Set([
  "turn.failed",
  "turn.timedout",
  "settlement.paused",
  "settlement.expired",
  "pump.latch_expired",
  "turn.session_missing",
  "turn.session_missing.runtime_retained",
  "checkpoint.failed",
  "snapshot.failed",
  "slack.form.failed",
])

export function isFailedRunAlert(alert: Pick<Alert, "name">): boolean {
  return FAILED_RUN_ALERTS.has(alert.name)
}

/** A stable, valid conversation key per failed-run kind. */
export function failedRunConversationKey(name: string): string {
  return `aboiteau-failed-run-${name}`.toLowerCase()
}

export function investigationPrompt(alert: Alert, date: string): string {
  return [
    `Aboiteau failed-run watch: ${alert.name}`,
    `Date: ${date}`,
    `Value: ${alert.value}`,
    `Message: ${alert.message}`,
    "",
    "Investigate this failed Aboiteau run. Read the affected conversation's state",
    "(settlementError, turn events, runtime status) and recent logs, name what",
    "failed, the likely cause, and the smallest safe fix. Say what you checked",
    "and what you could not check. Do NOT re-trigger runs, deploy, mutate R2/D1,",
    "answer permissions, or change configuration; propose only.",
  ].join("\n")
}

export async function investigateFailedRun(env: Env, alert: Alert, date: string): Promise<void> {
  const key = failedRunConversationKey(alert.name)
  const text = investigationPrompt(alert, date)
  await conversationStub(env, key).fetch("https://conversation/message", {
    method: "POST",
    body: JSON.stringify({ text, transport: "http" }),
  })
}
