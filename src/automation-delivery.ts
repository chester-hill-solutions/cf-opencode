import type { AutomationRun } from "./workspace-automation"

/** Why a run (or its Slack delivery) did not produce a visible result, and the next authorized step. */
export const automationReasonAdvice: Record<string, { reason: string; next: string }> = {
  webhook_paused: { reason: "The automation or webhook was paused.", next: "Resume both to accept new events." },
  event_filtered: { reason: "The event did not match this webhook.", next: "Check the event filter and test a sample." },
  invalid_mapping: { reason: "The event or selected fields were missing or invalid.", next: "Test a sample against the saved field mapping." },
  missed: { reason: "The scheduled time was missed and this rule skips missed runs.", next: "Wait for the next scheduled run, or enable catch-up in the schedule." },
  budget_denied: { reason: "The daily budget cannot admit another turn.", next: "Raise the daily budget in Work, then use Run now." },
  scope_changed: { reason: "The workspace or repository scope changed.", next: "Open the schedule in Work and save it again in the current workspace." },
  repository_unavailable: { reason: "The repository could not be verified with the current access.", next: "Check repository access in Work, then retry with Run now." },
  session_unavailable: { reason: "The agent session could not start.", next: "Open the conversation in Work and retry with Run now." },
  queue_full: { reason: "The work queue is full.", next: "Wait for queued work to finish, then use Run now." },
  admission_in_progress: { reason: "Another request is being admitted.", next: "Retry Run now shortly." },
  unavailable: { reason: "The workspace is temporarily unavailable.", next: "Retry Run now shortly; if it persists, open the run in Work." },
  idempotency_conflict: { reason: "This run request conflicts with an earlier request.", next: "Open the earlier run in Work; do not resend the same request." },
  idempotency_expired: { reason: "The earlier run request has expired.", next: "Use Run now to start a fresh run." },
  slack_unverified: { reason: "Slack delivery could not be verified for this thread.", next: "The result is retained in Work. Re-verify the Slack thread in the Work schedule, then use Run now or wait for the next run." },
  delivery_failed: { reason: "Slack did not accept the delivery.", next: "The result is retained in Work. Re-verify the Slack thread in the Work schedule." },
}

export function automationReasonText(reason: string | undefined): string {
  return (reason ? automationReasonAdvice[reason] : undefined)?.reason ?? "This run could not start."
}

const RESULT_LIMIT = 3000

function heading(run: AutomationRun): string {
  const trigger = run.trigger === "webhook" ? "Webhook" : run.trigger === "scheduled" ? "Scheduled" : "Run now"
  const turn = run.turnID ? " \u00b7 turn `" + run.turnID.slice(0, 8) + "`" : ""
  return trigger + " \u00b7 rule revision " + run.ruleRevision + turn
}

function boundedResult(text: string): string {
  return text.length <= RESULT_LIMIT ? text : text.slice(0, RESULT_LIMIT) + "\n\u2026 The full result is in Work."
}

/** One bounded Slack notice per saved-rule receipt; Work remains the retained record. */
export function formatAutomationSlackDelivery(run: AutomationRun, resultText?: string): string {
  const title = { webhook: "Webhook run", scheduled: "Scheduled run", manual: "Manual run" }[run.trigger]
  if (run.status === "queued") {
    const body = resultText ? boundedResult(resultText) : "The run finished in Work. Open Work for the result."
    return "*" + title + " complete*\n" + heading(run) + "\n\n" + body
  }
  const advice = automationReasonAdvice[run.reason ?? ""]
  const label = title + (run.status === "skipped" ? " skipped" : " blocked")
  const reason = advice?.reason ?? "This run could not start."
  const next = advice?.next ?? "Open this run in Work for details."
  return "*" + label + "*\n" + heading(run) + "\n" + reason + "\nNext: " + next
}
