import { callJson, callText, jsonForBlood, wasm } from "./runtime.js"
import { callFlag } from "./stored-json.js"

export interface ReconciliationResponseJson {
  status: number
  body: Record<string, unknown>
}

export type ReconciliationGateJson =
  | { ok: true }
  | { ok: false; status: number; body: Record<string, unknown> }

export type ReconciliationBuildGateJson =
  | { ok: true; reservation: { reservationID: string; date: string }; sessionID: string }
  | { ok: false; status: number; body: Record<string, unknown> }

export type ReconciliationAuthorityGateJson =
  | {
    ok: true
    snapshotID: string
    holdUSD: number
    projectedDayBasis: Record<string, unknown>
    currentBudgetBasis: Record<string, unknown>
  }
  | { ok: false; status: number; body: Record<string, unknown> }

export interface ReconciliationRetirementJson {
  conversationID: string
  reservationID: string
  date?: string
  reason: "released" | "cancelled_before_dispatch"
  retiredAt: number
  released?: boolean
  operatorReceiptID?: string
}

export interface ReconciliationHoldJson {
  conversationID?: string
  reservationID?: string
  date?: string
  kind: "reservation" | "legacy-reservation"
  invalidFields?: string[]
  costUSD?: number | null
}

export interface ReconciliationAuthorityJson {
  conversationID: string
  snapshotID: string
  holds: ReconciliationHoldJson[]
  legacyRows: unknown[]
  blockers?: unknown[]
  retirement?: ReconciliationRetirementJson
}

export type ReconciliationReviewGateJson =
  | { ok: true; authority: ReconciliationAuthorityJson }
  | { ok: false; status: number; body: Record<string, unknown> }

export type ReconciliationObservedActualJson =
  | {
    ok: true
    kind: "observed_actual"
    usageDatePresent: true
    usageDate: string
    actualCostUSD: number
    input: number
    output: number
    assistantMessageIDPresent: true
    assistantMessageID: string
    evidenceReference: string
    evidenceSource: string
    attributionLimit: boolean
  }
  | {
    ok: true
    kind: "acknowledged_unknown"
    usageDatePresent: false
    usageDate: null
    actualCostUSD: null
    input: null
    output: null
    assistantMessageIDPresent: false
    assistantMessageID: null
    evidenceReference: string
    evidenceSource: string
    attributionLimit: false
  }
  | { ok: false; status: number; body: Record<string, unknown> }

export interface ReconciliationDraftBaseJson {
  draftBaseJson: string
  tailJson: string
}

export type ReconciliationExistingGateJson =
  | { action: "none" }
  | { action: "conflict" }
  | { action: "existing"; receipt: Record<string, unknown> }

export type ReconciliationRetirementGateJson =
  | { ok: true; retirement: Record<string, unknown> }
  | { ok: false }

export type ReconciliationAckPlanJson =
  | { action: "response"; status: number; body: Record<string, unknown> }
  | { action: "clear"; replayed: boolean; receipt: Record<string, unknown>; retirement: Record<string, unknown> }

export interface OperatorReconciliationMarkerJson {
  receiptID: string
  reservationID: string
  kind: "observed_actual" | "acknowledged_unknown"
  createdAt: number
  usageDate: string | null
  actualCostUSD: number | null
}

export type ReconciliationClearPlanJson =
  | { action: "response"; status: number; body: Record<string, unknown> }
  | {
    action: "clear"
    replayed: boolean
    plan: {
      sessionID: string
      reservationID: string
      date: string
      marker: OperatorReconciliationMarkerJson
    }
  }

export interface ReconciliationClearReplyJson {
  status: number
  body: Record<string, unknown>
}

export const reconciliationBackend = {
  reconciliationStaticResponse(input: { kind: string }): ReconciliationResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.reconciliation_static_response(p, l, o, ol))
  },
  reconciliationLiveGate(input: unknown): ReconciliationGateJson {
    return callJson(input, (p, l, o, ol) => wasm.reconciliation_live_gate(p, l, o, ol))
  },
  reconciliationBuildGate(input: unknown): ReconciliationBuildGateJson {
    return callJson(input, (p, l, o, ol) => wasm.reconciliation_build_gate(p, l, o, ol))
  },
  reconciliationAuthorityGate(input: unknown): ReconciliationAuthorityGateJson {
    return callJson(input, (p, l, o, ol) => wasm.reconciliation_authority_gate(p, l, o, ol))
  },
  reconciliationReviewGate(input: unknown): ReconciliationReviewGateJson {
    return callJson(input, (p, l, o, ol) => wasm.reconciliation_review_gate(p, l, o, ol))
  },
  reconciliationObservedActual(input: unknown): ReconciliationObservedActualJson {
    return callJson(input, (p, l, o, ol) => wasm.reconciliation_observed_actual(p, l, o, ol))
  },
  reconciliationDraftBase(input: unknown): ReconciliationDraftBaseJson {
    return callJson(input, (p, l, o, ol) => wasm.reconciliation_draft_base(p, l, o, ol))
  },
  reconciliationDraftBody(input: unknown): string {
    return callText((p, l, o, ol) => wasm.reconciliation_draft_body(p, l, o, ol), jsonForBlood(input))
  },
  reconciliationSameReview(input: unknown): boolean {
    return callFlag(input, wasm.reconciliation_same_review)
  },
  reconciliationApplyEntry(input: unknown): ReconciliationGateJson {
    return callJson(input, (p, l, o, ol) => wasm.reconciliation_apply_entry(p, l, o, ol))
  },
  reconciliationApplyExistingGate(input: unknown): ReconciliationExistingGateJson {
    return callJson(input, (p, l, o, ol) => wasm.reconciliation_apply_existing_gate(p, l, o, ol))
  },
  reconciliationRetirementGate(input: unknown): ReconciliationRetirementGateJson {
    return callJson(input, (p, l, o, ol) => wasm.reconciliation_retirement_gate(p, l, o, ol))
  },
  reconciliationApplyAckPlan(input: unknown): ReconciliationAckPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.reconciliation_apply_ack_plan(p, l, o, ol))
  },
  reconciliationClearPlan(input: unknown): ReconciliationClearPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.reconciliation_clear_plan(p, l, o, ol))
  },
  reconciliationClearReply(input: unknown): ReconciliationClearReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.reconciliation_clear_reply(p, l, o, ol))
  },
}
