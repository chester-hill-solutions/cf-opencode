import { KEY_PATTERN } from "../../src/conversation-key-pattern"
import { agentKeyPrefix, parseConversationKey } from "../shared/contracts/tenancy"
import type { BranchReference, WorkspaceRepositoryBinding, WorkspaceRepositorySelection } from "../../src/workspace-repository"
import { parseWorkspaceRepositorySelection, sameWorkspaceRepositorySelection } from "../shared/contracts/workspace-repository"

export interface BranchAttempt { conversation: string; selection: WorkspaceRepositorySelection }

function readAttempt(entry: BranchAttempt, prefix: string) {
  const { conversation, selection } = entry
  if (typeof conversation !== "string" || !KEY_PATTERN.test(conversation) || !conversation.startsWith(prefix) ||
    conversation.length === prefix.length) throw new Error("Invalid branch conversation.")
  return { conversation, selection: parseWorkspaceRepositorySelection(selection) }
}

function readAttempts(key: string, prefix: string) {
  const values: unknown = JSON.parse(sessionStorage.getItem(key) ?? "[]")
  if (!Array.isArray(values) || values.length > 20) throw new Error("Invalid branch recovery list.")
  const attempts = values.map((value: BranchAttempt) => readAttempt(value, prefix))
  if (new Set(attempts.map(item => item.conversation)).size !== attempts.length) throw new Error("Duplicate branch attempt.")
  return attempts
}

function storageKey(scope: string, prefix: string) { return scope + ".branches." + prefix }

export function pendingBranches(scope: string | null, prefix: string): BranchAttempt[] {
  try { return scope ? readAttempts(storageKey(scope, prefix), prefix) : [] } catch { return [] }
}

/** Retain only a validated, unacknowledged selection in this tab. Confirmed
 * branches live in the server's conversation registry across devices. */
export function updateBranchAttempt(scope: string | null, attempt: BranchAttempt, remove = false) {
  const owner = parseConversationKey(attempt.conversation)
  if (!scope || !owner) throw new Error("Branch recovery is unavailable.")
  const prefix = agentKeyPrefix(owner)
  const key = storageKey(scope, prefix)
  const entries = readAttempts(key, prefix)
  const entry = readAttempt(attempt, prefix)
  const current = entries.find(value => value.conversation === entry.conversation)
  if (current && !sameWorkspaceRepositorySelection(current.selection, entry.selection)) {
    throw new Error("Check the previous branch selection first.")
  }
  const rest = entries.filter(value => value.conversation !== entry.conversation)
  if (!remove && rest.length >= 20) throw new Error("Check an earlier branch save first.")
  const next = remove ? rest : [entry, ...rest]
  if (next.length) sessionStorage.setItem(key, JSON.stringify(next))
  else sessionStorage.removeItem(key)
}

export function compareSavedBranch(
  actual: WorkspaceRepositoryBinding | null, attempted?: WorkspaceRepositorySelection, listed?: BranchReference,
) {
  if (listed && (!actual || listed.bindingID !== actual.bindingID || listed.workingBranch !== actual.workingBranch)) return "mismatch"
  if (attempted && actual && !sameWorkspaceRepositorySelection(actual, attempted)) return "mismatch"
  if (attempted && !listed) return "retry"
  return "ready"
}
