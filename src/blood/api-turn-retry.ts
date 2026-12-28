import { callJson, wasm } from "./runtime.js"

export interface TurnRetryRecordJson {
  turnID: string
  attempts: number
  afterMessageID: string
  nextAttemptAt: number
  reason: string
  promptedAt?: number
  promptFailures?: number
}

export interface TurnRetryResumePlanJson {
  action: "wait" | "deliver" | "resume"
  retry: TurnRetryRecordJson | null
  baseline: string | null
}

export interface TurnRetryGateJson {
  proceed: boolean
  turnID: string | null
}

export interface TurnRetryFailureJson {
  message: string
  at?: number
  id?: string
  [key: string]: unknown
}

export type TurnRetrySchedulePlanJson =
  | {
    action: "fail"
    failure: TurnRetryFailureJson
    patch: null
    nextAttemptAt: null
    counter: null
    event: null
    log: null
    job: null
  }
  | {
    action: "schedule"
    failure: null
    patch: { turnRetry: TurnRetryRecordJson }
    nextAttemptAt: number
    counter: string
    event: { type: "error"; message: string }
    log: {
      event: string
      fields: { conversationID: string; sessionID: string | null; attempt: number; nextAttemptAt: number }
    }
    job: {
      kind: "turn:observe"
      at: number
      payload: { reservationID: string | null; reservationDate: string | null; sessionID: string | null; reason: string }
    }
  }

export type TurnRetryDeliveryPlanJson =
  | { action: "skip"; sessionID: null; reservationID: null; text: null; delivery: null }
  | { action: "prompt"; sessionID: string; reservationID: string; text: string; delivery: "queue" }

export interface TurnRetryDeliverySuccessPlanJson {
  patch: { turnRetry: TurnRetryRecordJson }
}

export interface TurnRetryDeliveryFailurePlanJson {
  promptFailures: number
  limitReached: boolean
  patch: { turnRetry: TurnRetryRecordJson }
  event: { type: "error"; message: string } | null
  log: {
    event: string
    fields: { conversationID: string; sessionID: string | null; attempts: number }
  }
}

export const turnRetryBackend = {
  turnRetryActive(input: unknown): TurnRetryRecordJson | null {
    return callJson(input, (p, l, o, ol) => wasm.turn_retry_active(p, l, o, ol))
  },
  turnRetryResumePlan(input: unknown): TurnRetryResumePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_retry_resume_plan(p, l, o, ol))
  },
  turnRetryGate(input: unknown): TurnRetryGateJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_retry_gate(p, l, o, ol))
  },
  turnRetrySchedulePlan(input: unknown): TurnRetrySchedulePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_retry_schedule_plan(p, l, o, ol))
  },
  turnRetryDeliveryPlan(input: unknown): TurnRetryDeliveryPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_retry_delivery_plan(p, l, o, ol))
  },
  turnRetryDeliverySuccessPlan(input: unknown): TurnRetryDeliverySuccessPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_retry_delivery_success_plan(p, l, o, ol))
  },
  turnRetryDeliveryFailurePlan(input: unknown): TurnRetryDeliveryFailurePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_retry_delivery_failure_plan(p, l, o, ol))
  },
}