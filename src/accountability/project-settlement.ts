import { bounded, finiteAmount, isoFromMs, nonNegativeInt, redaction } from "./redact"
import { validDate } from "./schema"
import type { ConversationState } from "../state"
import { stateTurns } from "./sources"
import {
  base, isRecord, optionalBounded, validOptionalBoolean, validOptionalTime,
  type ProjectionContext, type ProjectionResult,
} from "./project"
import type { AccountabilityRecord } from "./schema"

function nullableIso(value: unknown): string | null {
  return isoFromMs(value)
}

function hasSettlement(state: ConversationState): boolean {
  return state.settlementError !== undefined || state.closedTurn !== undefined ||
    state.budgetReservation !== undefined || state.operatorReconciliation !== undefined || state.settlementProgress !== undefined
}

function validSettlementProgress(value: unknown): boolean {
  if (!isRecord(value)) return false
  const times = ["pausedAt", "lastAttemptAt", "nextRetryAt"].every((key) => validOptionalTime(value[key]))
  const attempts = value.attempts === undefined || nonNegativeInt(value.attempts) !== null
  return times && attempts && validOptionalBoolean(value.exhausted)
}

function validSettlementReservation(value: unknown): boolean {
  if (!isRecord(value)) return false
  const date = value.date === undefined || (typeof value.date === "string" && validDate(value.date))
  return date && bounded(value.reservationID) !== null && typeof value.dispatched === "boolean"
}

function validClosedTurn(value: unknown): boolean {
  if (!isRecord(value)) return false
  const reason = value.reason === "session_missing" || value.reason === "settlement_expired" || value.reason === "quota_stopped"
  return reason && isoFromMs(value.at) !== null && (value.sessionID === undefined || bounded(value.sessionID) !== null)
}

function validMarkerDate(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === "string" && validDate(value))
}

function validMarkerAmount(value: unknown): boolean {
  return value === null || value === undefined || finiteAmount(value) !== null
}

function validSettlementMarker(value: unknown): boolean {
  if (!isRecord(value)) return false
  const kind = value.kind === "observed_actual" || value.kind === "acknowledged_unknown"
  return kind && validMarkerDate(value.usageDate) && validMarkerAmount(value.actualCostUSD) &&
    bounded(value.receiptID) !== null && bounded(value.reservationID) !== null && isoFromMs(value.createdAt) !== null
}

function validOptionalField(value: unknown, valid: (item: unknown) => boolean): boolean {
  return value === undefined || valid(value)
}

function validSettlementState(state: ConversationState): boolean {
  if (!isRecord(state)) return false
  if (state.settlementError !== undefined && typeof state.settlementError !== "string") return false
  if (!validOptionalField(state.budgetReservation, validSettlementReservation)) return false
  if (!validOptionalField(state.settlementProgress, validSettlementProgress)) return false
  if (!validOptionalField(state.closedTurn, validClosedTurn)) return false
  if (!validOptionalField(state.operatorReconciliation, validSettlementMarker)) return false
  const active = state.turnID ? stateTurns(state).turns.find((turn) => isRecord(turn) && turn.id === state.turnID) : undefined
  return !active || validOptionalBoolean(active.repositoryUsageUnknown)
}

function settlementOccurredAt(state: ConversationState): string | null {
  const progress = state.settlementProgress
  const candidates = [progress?.pausedAt, progress?.lastAttemptAt, progress?.nextRetryAt,
    state.closedTurn?.at, state.operatorReconciliation?.createdAt]
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue
    const time = isoFromMs(candidate)
    if (time) return time
  }
  return null
}

function settlementStateValue(state: ConversationState): "paused" | "closed" | "hold" | "reconciled" {
  if (state.settlementError !== undefined) return "paused"
  if (state.closedTurn !== undefined) return "closed"
  if (state.budgetReservation !== undefined) return "hold"
  return "reconciled"
}

function settlementProgress(progress: ConversationState["settlementProgress"]) {
  if (!progress) return null
  return {
    pausedAt: nullableIso(progress.pausedAt), lastAttemptAt: nullableIso(progress.lastAttemptAt),
    attempts: nonNegativeInt(progress.attempts), nextRetryAt: nullableIso(progress.nextRetryAt),
    exhausted: progress.exhausted === true,
  }
}

function settlementClosedTurn(closed: ConversationState["closedTurn"]) {
  if (!closed) return null
  const at = isoFromMs(closed.at)
  if (!at) return null
  return { at, reason: closed.reason, sessionID: optionalBounded(closed.sessionID) }
}

function settlementReconciliation(marker: ConversationState["operatorReconciliation"]) {
  if (!marker) return null
  const createdAt = isoFromMs(marker.createdAt)
  const receiptID = bounded(marker.receiptID)
  const reservationID = bounded(marker.reservationID)
  if (!createdAt || !receiptID || !reservationID) return null
  return {
    receiptID, reservationID,
    kind: marker.kind, createdAt, usageDate: marker.usageDate, actualCostUSD: finiteAmount(marker.actualCostUSD),
  }
}

function settlementRepositoryUsageUnknown(state: ConversationState): boolean {
  const active = state.turnID ? stateTurns(state).turns.find((turn) => isRecord(turn) && turn.id === state.turnID) : undefined
  return isRecord(active) && active.repositoryUsageUnknown === true
}

export function projectSettlement(ctx: ProjectionContext, state: ConversationState): ProjectionResult<AccountabilityRecord> {
  if (!hasSettlement(state)) return { record: null, invalid: false }
  if (!validSettlementState(state)) return { record: null, invalid: true }
  const reservation = state.budgetReservation
  const record: AccountabilityRecord = {
    ...base(ctx, {
      recordID: `usage.settlement:conversation:${bounded(state.turnID) ?? bounded(state.sessionID) ?? "current"}`,
      occurredAt: settlementOccurredAt(state),
      recordedAt: null,
      source: { store: "conversation", pointer: "state.settlement", schema: "ConversationState.settlement" },
      redactions: state.settlementError !== undefined
        ? [redaction("settlement.reason", "content", "omit_freeform_reason")] : [],
    }),
    kind: "usage.settlement",
    payload: {
      state: settlementStateValue(state),
      turnID: optionalBounded(state.turnID),
      sessionID: optionalBounded(state.sessionID),
      holdActive: Boolean(reservation),
      reservationID: optionalBounded(reservation?.reservationID),
      holdDispatched: reservation ? reservation.dispatched : null,
      progress: settlementProgress(state.settlementProgress),
      closedTurn: settlementClosedTurn(state.closedTurn),
      operatorReconciliation: settlementReconciliation(state.operatorReconciliation),
      repositoryUsageUnknown: settlementRepositoryUsageUnknown(state),
    },
  }
  return { record, invalid: false }
}
