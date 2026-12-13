import { KEY_PATTERN } from "../../src/conversation-key"
import { agentKeyPrefix, parseConversationKey, type AgentRef } from "../../src/tenancy"
import { TURN_KEY_WINDOW_MS } from "../../src/turn-policy"
import type { WorkOrderInput } from "../../src/work-order"

const STORAGE_PREFIX = "aboiteau.work.submissions."
const MAX_SAVED_SUBMISSIONS = 20
const ATTEMPT_KEY = /^[a-f0-9-]{36}$/
const FINGERPRINT = /^[a-f0-9]{64}$/
const TURN_ID = /^[A-Za-z0-9_-]{1,128}$/

interface SubmissionIdentity {
  conversation: string
  key: string
  startedAt: number
}

export type PendingSubmission = SubmissionIdentity & { kind: "pending"; fingerprint: string; chat?: true }
type FinishedSubmission = SubmissionIdentity & { kind: "receipt"; turnID: string }
type RefusedSubmission = SubmissionIdentity & { kind: "conflict" | "expired" | "missing" }
export type WorkSubmission = PendingSubmission | FinishedSubmission | RefusedSubmission

async function fingerprint(value: string[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
}

export async function workSubmissionScope(token: string): Promise<string | null> {
  try {
    return STORAGE_PREFIX + await fingerprint(["workspace recovery", token])
  } catch {
    return null
  }
}

export function workPromptFingerprint(key: string, text: string, workOrder?: WorkOrderInput): Promise<string> {
  const parts = ["queued prompt", key, text]
  if (workOrder && "retainGoal" in workOrder) parts.push("chat-goal")
  else if (workOrder) parts.push(workOrder.context ?? "", workOrder.constraints ?? "", workOrder.acceptanceCriteria ?? "")
  return fingerprint(parts)
}

export function submissionCanReplay(entry: WorkSubmission, now = Date.now()): entry is PendingSubmission {
  return entry.kind === "pending" && now >= entry.startedAt && now - entry.startedAt < TURN_KEY_WINDOW_MS
}

function submissionIdentity(value: Partial<WorkSubmission>): boolean {
  return typeof value.conversation === "string" && KEY_PATTERN.test(value.conversation) &&
    typeof value.key === "string" && ATTEMPT_KEY.test(value.key) &&
    typeof value.startedAt === "number" && Number.isSafeInteger(value.startedAt) && value.startedAt >= 0
}

function isStoredTurnID(value: unknown): value is string {
  return typeof value === "string" && TURN_ID.test(value)
}

function validSubmission(value: unknown): value is WorkSubmission {
  if (!value || typeof value !== "object") return false
  const entry = value as Partial<WorkSubmission>
  if (!submissionIdentity(entry)) return false
  switch (entry.kind) {
    case "pending":
      return typeof entry.fingerprint === "string" && FINGERPRINT.test(entry.fingerprint)
    case "receipt":
      return isStoredTurnID(entry.turnID)
    case "conflict":
    case "expired":
    case "missing":
      return true
    default:
      return false
  }
}

function submissionBucket(scope: string, agent?: AgentRef) {
  return agent ? scope + ".requests." + agentKeyPrefix(agent) : scope
}

function readSubmissions(scope: string, agent?: AgentRef): WorkSubmission[] {
  let data: unknown
  try {
    // An existing agent bucket always wins, even after its last request is cleared.
    const saved = agent ? sessionStorage.getItem(submissionBucket(scope, agent)) : null
    data = JSON.parse(saved ?? sessionStorage.getItem(scope) ?? "[]")
  } catch {
    throw new Error("This tab could not read saved Work requests.")
  }
  if (!Array.isArray(data) || data.length > MAX_SAVED_SUBMISSIONS || !data.every(validSubmission)) {
    throw new Error("Saved Work requests could not be read.")
  }
  if (!agent) return data
  const prefix = agentKeyPrefix(agent)
  return data.filter(entry => entry.conversation.startsWith(prefix) && entry.conversation.length > prefix.length)
}

export function readWorkSubmissions(scope: string | null, agent?: AgentRef): WorkSubmission[] {
  if (!scope) return []
  try {
    return readSubmissions(scope, agent)
  } catch {
    return []
  }
}

function keepSubmissionsBounded(entries: WorkSubmission[], next: WorkSubmission | undefined) {
  if (entries.length <= MAX_SAVED_SUBMISSIONS) return
  const oldestReceipt = entries.map(entry => entry.kind === "receipt" && entry !== next).lastIndexOf(true)
  if (oldestReceipt < 0) throw new Error("Too many requests are awaiting recovery in this tab. Resolve one before starting another conversation.")
  entries.splice(oldestReceipt, 1)
}

function verifyReplacement(saved: WorkSubmission | undefined, expected: WorkSubmission | undefined) {
  if (saved?.key !== expected?.key || saved?.kind !== expected?.kind) {
    throw new Error("This request changed. Reopen the conversation to see its saved state.")
  }
}

/**
 * Compare the saved attempt before changing it. Another panel can resolve a
 * request while this one is fingerprinting a draft or waiting on the network.
 */
export function replaceWorkSubmission(
  scope: string | null, conversation: string, current: WorkSubmission | undefined, next: WorkSubmission | undefined,
): WorkSubmission[] {
  if (!scope) throw new Error("This browser could not save the request for recovery.")
  const agent = parseConversationKey(conversation)
  if (next && next.conversation !== conversation) throw new Error("The request belongs to a different conversation.")
  const entries = readSubmissions(scope, agent)
  const saved = entries.find(entry => entry.conversation === conversation)
  verifyReplacement(saved, current)
  const retained = entries.filter(entry => entry.conversation !== conversation)
  if (next) retained.unshift(next)
  // Prioritize unresolved work over receipts when reaching the storage limit.
  keepSubmissionsBounded(retained, next)
  try {
    sessionStorage.setItem(submissionBucket(scope, agent), JSON.stringify(retained))
  } catch {
    throw new Error("This tab could not save the Work request for recovery.")
  }
  return retained
}
