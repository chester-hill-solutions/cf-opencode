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
  if (!token) return null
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

function validPending(entry: Partial<PendingSubmission>) {
  return (entry.chat === undefined || entry.chat === true) && typeof entry.fingerprint === "string" && FINGERPRINT.test(entry.fingerprint)
}

function validSubmission(value: unknown): value is WorkSubmission {
  if (!value || typeof value !== "object") return false
  const entry = value as Partial<WorkSubmission>
  if (!submissionIdentity(entry)) return false
  switch (entry.kind) {
    case "pending":
      return validPending(entry)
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

// Only recovery metadata can cross the storage boundary. In particular, never
// write unknown properties from a malformed or older cache back to the tab.
function metadata(entry: WorkSubmission): WorkSubmission {
  const { conversation, key, startedAt, kind } = entry
  const identity = { conversation, key, startedAt }
  if (kind === "pending") return { ...identity, kind, fingerprint: entry.fingerprint, ...(entry.chat ? { chat: true } : {}) }
  if (kind === "receipt") return { ...identity, kind, turnID: entry.turnID }
  return { ...identity, kind }
}

function rows(raw: string | null): unknown[] {
  if (!raw) return []
  let data: unknown
  try { data = JSON.parse(raw) } catch { return [] }
  return Array.isArray(data) ? data : []
}

function decode(raw: string | null, agent?: AgentRef): WorkSubmission[] {
  const prefix = agent ? agentKeyPrefix(agent) : ""
  const valid = new Map<string, WorkSubmission>()
  for (const value of rows(raw)) {
    if (!validSubmission(value)) continue
    const key = value.conversation
    if (!key.startsWith(prefix) || key.length === prefix.length) continue
    const previous = valid.get(key)
    if (!previous || value.startedAt > previous.startedAt) valid.set(key, metadata(value))
  }
  return [...valid.values()]
}

type TabState = { saved: WorkSubmission[]; entries: WorkSubmission[]; readable: boolean }
// A per-document fallback, keyed by the hashed account and exact agent.
// Preserve the last readable baseline so an unavailable cache is never
// overwritten blind when sessionStorage starts working again.
const page = new Map<string, TabState>()

function same(a?: WorkSubmission, b?: WorkSubmission) {
  return JSON.stringify(a && metadata(a)) === JSON.stringify(b && metadata(b))
}

function supersedes(entry?: WorkSubmission, saved?: WorkSubmission) {
  if (!entry || !saved) return false
  // An older receipt can resurface after getItem starts working again.
  if (entry.key !== saved.key) return entry.startedAt > saved.startedAt
  return entry.kind === "receipt" && saved.kind === "pending" && entry.startedAt >= saved.startedAt
}

function reconcile(saved: WorkSubmission[], previous?: TabState) {
  if (!previous) return saved
  const byConversation = new Map(saved.map(entry => [entry.conversation, entry]))
  const local = new Map(previous.entries.map(entry => [entry.conversation, entry]))
  const base = new Map(previous.saved.map(entry => [entry.conversation, entry]))
  for (const conversation of new Set([...base.keys(), ...local.keys()])) {
    const entry = local.get(conversation)
    const current = byConversation.get(conversation)
    if (!supersedes(entry, current) && !same(current, base.get(conversation))) continue
    if (entry) byConversation.set(conversation, entry)
    else byConversation.delete(conversation)
  }
  return [...byConversation.values()].sort((a, b) => b.startedAt - a.startedAt)
}

function readSubmissions(scope: string, agent?: AgentRef): TabState {
  const bucket = submissionBucket(scope, agent)
  const previous = page.get(bucket)
  let raw: string | null
  try {
    // Even an empty agent bucket supersedes the old shared cache.
    raw = sessionStorage.getItem(bucket)
    if (agent && raw === null) raw = sessionStorage.getItem(scope)
  } catch {
    return { saved: previous?.saved ?? [], entries: previous?.entries ?? [], readable: false }
  }
  const saved = decode(raw, agent)
  return { saved, entries: reconcile(saved, previous), readable: true }
}

export function readWorkSubmissions(scope: string | null, agent?: AgentRef): WorkSubmission[] {
  if (!scope) return []
  const state = readSubmissions(scope, agent)
  page.set(submissionBucket(scope, agent), state)
  return state.entries
}

export function temporaryRecovery(scope: string | null, conversation: string) {
  if (!scope) return false
  const state = page.get(submissionBucket(scope, parseConversationKey(conversation)))
  if (!state) return false
  return !state.readable || !same(state.entries.find(e => e.conversation === conversation),
    state.saved.find(e => e.conversation === conversation))
}

function cache(bucket: string, previous: TabState, entries: WorkSubmission[]) {
  // Keep every unresolved request and only the most recent receipts that fit.
  // If no slot is free, leave storage intact and track overflow on this page.
  let slots = MAX_SAVED_SUBMISSIONS - entries.filter(entry => entry.kind !== "receipt").length
  const saved = entries.filter(entry => entry.kind !== "receipt" || slots-- > 0)
  if (previous.readable && saved.length <= MAX_SAVED_SUBMISSIONS) {
    try {
      sessionStorage.setItem(bucket, JSON.stringify(saved))
      page.set(bucket, { saved, entries: saved, readable: true })
      return saved
    } catch { /* Quota and storage permissions do not decide server admission. */ }
  }
  page.set(bucket, { ...previous, entries })
  return entries
}

/** Compare the whole saved attempt before dispatch or applying a late result. */
export function replaceWorkSubmission(
  scope: string | null, conversation: string, current: WorkSubmission | undefined, next: WorkSubmission | undefined,
): WorkSubmission[] {
  if (!scope) throw new Error("Verify your workspace before sending.")
  if (next && next.conversation !== conversation) throw new Error("The request belongs to a different conversation.")
  if (next && !validSubmission(next)) throw new Error("Invalid request metadata.")
  const agent = parseConversationKey(conversation)
  const state = readSubmissions(scope, agent)
  if (!same(state.entries.find(entry => entry.conversation === conversation), current)) {
    throw new Error("This request changed. Reopen the conversation to see its saved state.")
  }
  const retained = state.entries.filter(entry => entry.conversation !== conversation)
  if (next) retained.unshift(metadata(next))
  return cache(submissionBucket(scope, agent), state, retained)
}
