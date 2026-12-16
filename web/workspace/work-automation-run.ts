import { useState } from "react"
import type { AutomationRun, AutomationStatus } from "../../src/workspace-automation"
import { clearStoredAutomationAttempt, readStoredAutomationAttempt, writeStoredAutomationAttempt, type StoredAutomationAttempt } from "./automation-attempt-storage"
import { lookupAutomationAttempt, newAutomationAttempt, submitAutomationAttempt } from "./work-data"

export type ManualRunAction = "run" | "check" | "retry" | "dismiss"

interface RecoverySource {
  token: string
  conversation: string
  recoveryScope: string | null
}

interface RecoveryActions {
  perform(action: ManualRunAction, operation: () => Promise<void>): Promise<void>
  reportRun(run: AutomationRun, action: "run" | "check" | "retry"): void
  reportNotice(message: string): void
}

const unavailable = "This tab could not read saved run recovery. Reload Work before starting a run."

function savedAttempt({ recoveryScope, conversation }: RecoverySource) {
  try {
    return recoveryScope ? { available: true, attempt: readStoredAutomationAttempt(recoveryScope, conversation) }
      : { available: false, attempt: null }
  } catch { return { available: false, attempt: null } }
}

function stillMatches(saved: StoredAutomationAttempt, status: AutomationStatus | null): boolean {
  return status?.rule?.ruleID === saved.ruleID && status.rule.revision === saved.revision &&
    status.scope?.profileID === saved.scope.profileID && status.scope.bindingID === saved.scope.bindingID
}

function exactSaved(recoveryScope: string, conversation: string, expected: StoredAutomationAttempt) {
  const saved = readStoredAutomationAttempt(recoveryScope, conversation)
  if (!saved || saved.requestID !== expected.requestID || saved.ruleID !== expected.ruleID || saved.revision !== expected.revision ||
    saved.scope.profileID !== expected.scope.profileID || saved.scope.bindingID !== expected.scope.bindingID) {
    throw new Error("The saved run changed. Reopen Work to check the current request.")
  }
  return saved
}

async function admit(token: string, attempt: StoredAutomationAttempt) {
  const result = await submitAutomationAttempt(token, attempt.conversation, attempt)
  if (!result.run) throw result.cause
  return result.run
}

export function useAutomationRunRecovery(source: RecoverySource, status: AutomationStatus | null, actions: RecoveryActions) {
  const { token, conversation, recoveryScope } = source
  const [saved, setSaved] = useState(() => savedAttempt(source))
  const [retryID, setRetryID] = useState<string | null>(null)
  const { attempt } = saved
  const canRetry = !!attempt && retryID === attempt.requestID && stillMatches(attempt, status)

  function clear(recoveryScope: string, current: StoredAutomationAttempt) {
    clearStoredAutomationAttempt(recoveryScope, conversation, current.requestID)
    setSaved({ available: true, attempt: null })
  }

  const run = () => actions.perform("run", async () => {
    if (!recoveryScope || !saved.available || !status?.rule || !status.scope || attempt) return
    const next = { ...newAutomationAttempt(conversation, status.rule), scope: status.scope }
    writeStoredAutomationAttempt(recoveryScope, next)
    setSaved({ available: true, attempt: next })
    actions.reportRun(await admit(token, next), "run")
    clear(recoveryScope, next)
  })

  const check = () => actions.perform("check", async () => {
    if (!recoveryScope || !attempt) return
    setRetryID(null)
    const current = exactSaved(recoveryScope, conversation, attempt)
    const found = await lookupAutomationAttempt(token, conversation, current)
    if (found) {
      actions.reportRun(found, "check")
      clear(recoveryScope, current)
      return
    }
    if (!stillMatches(current, status)) {
      actions.reportNotice("Work could not confirm the previous run for this schedule.")
      return
    }
    setRetryID(current.requestID)
    actions.reportNotice("Work could not confirm the previous run. Retrying can start the saved work if the original request never arrived.")
  })

  const retry = () => actions.perform("retry", async () => {
    if (!recoveryScope || !attempt || !canRetry) return
    setRetryID(null)
    const current = exactSaved(recoveryScope, conversation, attempt)
    if (!stillMatches(current, status)) throw new Error("The automation changed. Check the previous run again.")
    actions.reportRun(await admit(token, current), "retry")
    clear(recoveryScope, current)
  })

  const dismiss = () => actions.perform("dismiss", async () => {
    if (!recoveryScope || !attempt) return
    setRetryID(null)
    clear(recoveryScope, exactSaved(recoveryScope, conversation, attempt))
    actions.reportNotice("Recovery was cleared from this tab. The previous run may still exist.")
  })
  return { attempt, run, check, retry, dismiss, canRetry, available: saved.available, error: saved.available ? "" : unavailable }
}
