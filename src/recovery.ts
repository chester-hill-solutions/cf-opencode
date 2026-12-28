import { turnsBackend } from "./blood/api-turns"
import { baseBackend } from "./blood/api-base"
import type { ConversationState } from "./state"
import { hasVerifiedStop, transitionedTurn, turnByID } from "./turns"

export interface AdmissionRecovery {
  active(): boolean
  pumping(): boolean
  pendingUpgrade(): Promise<boolean>
  pendingMaintenance?(): Promise<boolean>
}

export type RecoveryAction = "retry" | "cancel_before_dispatch" | "force_stop" | "abandon"

/** True for the operator actions this build understands. */
export function isRecoveryAction(value: unknown): value is RecoveryAction {
  return turnsBackend.isRecoveryAction(value)
}

/** Parse one operator recovery request: an action and a SHA-256 snapshot. */
export function recoveryRequest(value: unknown): { action: RecoveryAction; expectedSnapshotID: string } | undefined {
  const result = turnsBackend.recoveryRequest<{ action: string; expectedSnapshotID: string }>(value)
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
  return turnsBackend.recoveryQueueSummary(state)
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
  return turnsBackend.classifyRecovery({ ...input, now: Date.now() }) as RecoveryClassification
}

/** Recovery must not move to a different dispatch in a reused session. */
export function recoveryOwner(state: ConversationState): string {
  const turn = state.turnID ? turnByID(state, state.turnID) : undefined
  return JSON.stringify([
    state.turnID, state.runStartedAt, state.sessionID, state.budgetReservation, state.phase,
    turn?.state, turn?.acceptedAt, turn?.startedAt, turn?.sessionID, turn?.reservationID, turn?.cancellation,
  ])
}

/** Drop the pending prompts and delivery records a dead turn can never consume. */
export function orphanFreeState(state: ConversationState): Pick<ConversationState, "pending" | "permissionNotifications"> {
  return baseBackend.recoveryOrphanFreeState<Pick<ConversationState, "pending" | "permissionNotifications">>({
    state: {
      sessionID: state.sessionID,
      pending: state.pending,
      permissionNotifications: state.permissionNotifications,
    },
  })
}

/** A shared session or timestamp cannot link a historical turn to this hold. */
export function consistentOwner(state: ConversationState): boolean {
  if (state.turnID === undefined || !state.budgetReservation?.dispatched) return true
  const turn = turnByID(state, state.turnID)
  return !!turn && (turn.state === "running" || turn.state === "dispatched") &&
    turn.sessionID === state.sessionID && turn.reservationID === state.budgetReservation.reservationID &&
    typeof turn.startedAt === "number" && turn.startedAt > 0
}

/** Orphan prompt cleanup and ID-less dispatches do not authorize a turn transition. */
export function abandonTransition(state: ConversationState, expectedOwner: string) {
  if (!consistentOwner(state) || recoveryOwner(state) !== expectedOwner) return { result: false }
  const turn = state.budgetReservation?.dispatched && state.turnID ? turnByID(state, state.turnID) : undefined
  const stopped = hasVerifiedStop(turn)
  const moved = turn && transitionedTurn(state, turn.id, {
    state: stopped ? "cancelled" : "failed",
    finishedAt: Date.now(),
    failureReason: "operator_abandoned",
    cancellation: { ...turn.cancellation, requested: true, observedStop: stopped, settled: true },
  })
  const next: ConversationState = {
    ...(moved?.next ?? state),
    phase: "idle",
    budgetReservation: undefined,
    runStartedAt: undefined,
    settlementError: undefined,
    settlementProgress: undefined,
    closedTurn: undefined,
    turnRetry: undefined,
    turnID: undefined,
    ...orphanFreeState(state),
  }
  return { next, result: true }
}

function localSnapshot(state: ConversationState) {
  return {
    owner: recoveryOwner(state),
    phase: state.phase ?? "idle",
    sessionID: state.sessionID ?? null,
    reservation: state.budgetReservation ?? null,
    queue: recoveryQueueSummary(state),
    usageCursor: state.usageCursor ?? null,
    usageTerminal: state.usageTerminal ?? null,
    usageExecution: state.usageExecution ?? null,
    usageError: state.usageError ?? null,
    settlementError: state.settlementError ?? null,
    lastTurnError: state.lastTurnError ?? null,
  }
}

/** Hash the exact local/authority/live evidence used for a recovery decision. */
export async function recoverySnapshotID(input: {
  conversationID: string
  state: ConversationState
  authority?: RecoveryAuthority
  live: RecoveryLiveState
  scheduler?: RecoverySchedulerEvidence
}): Promise<string> {
  const state = input.state
  const snapshot = {
    conversationID: input.conversationID,
    local: localSnapshot(state),
    authority: input.authority ? {
      conversationID: input.authority.conversationID,
      snapshotID: input.authority.snapshotID,
      holds: input.authority.holds,
      legacyRows: input.authority.legacyRows,
      blockers: input.authority.blockers,
      retirement: input.authority.retirement ?? null,
    } : null,
    live: input.live,
    ...(input.scheduler !== undefined ? { scheduler: input.scheduler } : {}),
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(snapshot)))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}
