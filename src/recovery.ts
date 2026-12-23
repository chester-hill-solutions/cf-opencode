import { backend } from "./blood/backend"
import type { ConversationState } from "./state"

export type RecoveryAction = "retry" | "cancel_before_dispatch" | "force_stop" | "abandon"

/** True for the operator actions this build understands. */
export function isRecoveryAction(value: unknown): value is RecoveryAction {
  return backend.isRecoveryAction(value)
}

/** Parse one operator recovery request: an action and a SHA-256 snapshot. */
export function recoveryRequest(value: unknown): { action: RecoveryAction; expectedSnapshotID: string } | undefined {
  const result = backend.recoveryRequest<{ action: string; expectedSnapshotID: string }>(value)
  if (!result.ok || result.value === null) return undefined
  return { action: result.value.action as RecoveryAction, expectedSnapshotID: result.value.expectedSnapshotID }
}

export interface RecoveryRetirement {
  conversationID: string
  reservationID: string
  date?: string
  reason: "released" | "cancelled_before_dispatch"
  retiredAt: number
  released?: boolean
}

export interface RecoveryHold {
  conversationID?: string
  reservationID?: string
  date?: string
  kind: "reservation" | "legacy-reservation"
  invalidFields?: string[]
  costUSD?: number | null
}

export interface RecoveryAuthority {
  conversationID: string
  snapshotID: string
  holds: RecoveryHold[]
  legacyRows: unknown[]
  blockers?: unknown[]
  retirement?: RecoveryRetirement
}

/** Read-only scheduler/storage evidence for sealed idle recovery. */
export interface RecoverySchedulerEvidence {
  sealed: boolean
  epoch: number
  checkpointPending: boolean
  checkpointRetryAt?: number
  idleIntent?: unknown
  leaseIntent?: unknown
  claims?: unknown
  activeJobs: number
  pendingUpgrade: boolean
}

export interface RecoveryLiveState {
  admitting: boolean
  pumping: boolean
}

export interface RecoveryClassification {
  kind: "none" | "undispatched" | "dispatched" | "sealed_idle" | "blocked" | "orphaned"
  blockers: string[]
  actions: RecoveryAction[]
}

export interface RecoveryQueueSummary {
  depth: number
  head: null | {
    id: string
    source: string
    enqueuedAt: number
    attempts: number
    nextAttemptAt: number | null
    lastError: string | null
  }
}

/** Read-only queue metadata; prompt contents are never part of recovery evidence. */
export function recoveryQueueSummary(state: ConversationState): RecoveryQueueSummary {
  return backend.recoveryQueueSummary(state)
}

/** Classify only from persisted ownership and explicitly labelled cached fences.
 * Decisions run in blood/backend/recovery.blood with the host clock passed explicitly. */
export function classifyRecovery(input: {
  conversationID: string
  state: ConversationState
  authority?: RecoveryAuthority
  live: RecoveryLiveState
  scheduler?: RecoverySchedulerEvidence
}): RecoveryClassification {
  return backend.classifyRecovery({ ...input, now: Date.now() }) as RecoveryClassification
}

/** Hash the exact local/authority/live evidence used for a recovery decision. */
export async function recoverySnapshotID(input: {
  conversationID: string
  state: ConversationState
  authority?: RecoveryAuthority
  live: RecoveryLiveState
  scheduler?: RecoverySchedulerEvidence
}): Promise<string> {
  return backend.recoverySnapshotId({ ...input, now: Date.now() })
}
