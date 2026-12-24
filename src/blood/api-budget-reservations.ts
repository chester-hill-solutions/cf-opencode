import { callJson, wasm } from "./runtime.js"

export interface BudgetReservationJson {
  reservationID: string
  date?: string
  dispatched: boolean
}

export interface BudgetReservationRequestJson {
  conversationID: string
  reservationID: string
  costUSD: number
}

export type BudgetReservationAcquirePlanJson =
  | { action: "already-dispatched"; message: string; reservation: BudgetReservationJson }
  | { action: "reserve"; request: BudgetReservationRequestJson }

export interface BudgetReservationDeniedJson {
  kind: "denied"
  message: string
  spentUSD: number
  reservedUSD: number
  budgetUSD: number
}

export interface BudgetReservationConflictJson {
  kind: "conflict"
  message: string
}

export interface BudgetReservationUnavailableJson {
  kind: "unavailable"
  message: string
}

export type BudgetReservationAcquireResponseJson =
  | { action: "denied"; clearDenied: boolean; result: BudgetReservationDeniedJson }
  | { action: "conflict"; clearDenied: boolean; result: BudgetReservationConflictJson }
  | { action: "unavailable"; result: BudgetReservationUnavailableJson }
  | { action: "save"; reservationID: string; date: string }

export type BudgetReservationSavedResultJson =
  | { kind: "granted"; reservation: BudgetReservationJson }
  | { kind: "unavailable"; message: string }

export type BudgetReservationMarkPlanJson =
  | { proceed: false }
  | { proceed: true; date: string }

export interface BudgetReservationObservationPayloadJson {
  reservationID: string
  reservationDate: string
  sessionID: string | null
  reason: "queued-prompt-dispatched" | "prompt-dispatched"
}

export interface BudgetReservationObservePlanJson {
  at: number
  hasSessionID: boolean
  payload: BudgetReservationObservationPayloadJson
}

export interface BudgetReservationReleaseRequestJson {
  conversationID: string
  reservationID: string
  date: string
}

export type BudgetReservationReleasePlanJson =
  | { action: "skip" }
  | { action: "need-current" }
  | { action: "release"; request: BudgetReservationReleaseRequestJson }

export type BudgetReservationReleaseResponseJson = { action: "clear" } | { action: "skip" }

export const budgetReservationsBackend = {
  budgetReservationAcquirePlan(input: unknown): BudgetReservationAcquirePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.budget_reservation_acquire_plan(p, l, o, ol))
  },
  budgetReservationAcquireResponse(input: unknown): BudgetReservationAcquireResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.budget_reservation_acquire_response(p, l, o, ol))
  },
  budgetReservationAcquireSaved<T>(input: unknown): T {
    return callJson(input, (p, l, o, ol) => wasm.budget_reservation_acquire_saved(p, l, o, ol))
  },
  budgetReservationMarkDispatchedPlan(input: unknown): BudgetReservationMarkPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.budget_reservation_mark_dispatched_plan(p, l, o, ol))
  },
  budgetReservationMarkDispatchedObserve(input: unknown): BudgetReservationObservePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.budget_reservation_mark_dispatched_observe(p, l, o, ol))
  },
  budgetReservationReleasePlan(input: unknown): BudgetReservationReleasePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.budget_reservation_release_plan(p, l, o, ol))
  },
  budgetReservationReleaseResponse(input: unknown): BudgetReservationReleaseResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.budget_reservation_release_response(p, l, o, ol))
  },
}
