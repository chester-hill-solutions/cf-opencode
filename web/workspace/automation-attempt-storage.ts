import { KEY_PATTERN } from "../../src/conversation-key-pattern"
import type { AutomationScope } from "../../src/conversation-state"
import type { AutomationAttempt } from "./work-data"

export type StoredAutomationAttempt = AutomationAttempt & { scope: AutomationScope }

const prefix = "aboiteau.work.automation.v1."
const maximum = 50
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

function validIdentity(attempt: Partial<StoredAutomationAttempt>): boolean {
  return typeof attempt.conversation === "string" && KEY_PATTERN.test(attempt.conversation) &&
    typeof attempt.requestID === "string" && uuid.test(attempt.requestID) &&
    typeof attempt.ruleID === "string" && uuid.test(attempt.ruleID) &&
    typeof attempt.revision === "number" && Number.isSafeInteger(attempt.revision) && attempt.revision > 0
}

function validScope(scope: Partial<AutomationScope> | undefined): boolean {
  return typeof scope?.profileID === "string" && scope.profileID.length > 0 && scope.profileID.length <= 200 &&
    (scope.bindingID === null || (typeof scope.bindingID === "string" && uuid.test(scope.bindingID)))
}

function key(recoveryScope: string, conversation: string) {
  return prefix + JSON.stringify([recoveryScope, conversation])
}

export function readStoredAutomationAttempt(recoveryScope: string, conversation: string): StoredAutomationAttempt | null {
  const raw = sessionStorage.getItem(key(recoveryScope, conversation))
  if (raw === null) return null
  const attempt = JSON.parse(raw) as Partial<StoredAutomationAttempt> | null
  if (!attempt || attempt.conversation !== conversation || !validIdentity(attempt) || !validScope(attempt.scope)) {
    throw new Error("The saved automation recovery record could not be verified.")
  }
  return attempt as StoredAutomationAttempt
}

export function writeStoredAutomationAttempt(recoveryScope: string, attempt: StoredAutomationAttempt) {
  if (readStoredAutomationAttempt(recoveryScope, attempt.conversation)) {
    throw new Error("A previous run is saved. Check it before starting another run.")
  }
  let saved = 0
  for (let index = 0; index < sessionStorage.length; index++) {
    if (sessionStorage.key(index)?.startsWith(prefix)) saved++
  }
  if (saved >= maximum) throw new Error("This tab has too many saved automation requests.")
  try { sessionStorage.setItem(key(recoveryScope, attempt.conversation), JSON.stringify(attempt)) }
  catch { throw new Error("This tab could not save run recovery. The run was not started.") }
}

export function clearStoredAutomationAttempt(recoveryScope: string, conversation: string, requestID: string) {
  if (readStoredAutomationAttempt(recoveryScope, conversation)?.requestID !== requestID) return
  sessionStorage.removeItem(key(recoveryScope, conversation))
}
