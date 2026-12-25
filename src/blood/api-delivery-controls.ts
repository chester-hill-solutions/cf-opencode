import { callJson, callText, jsonForBlood, wasm } from "./runtime.js"

export interface DeliveryQueueSlackTargetJson {
  channel: string
  replyTs?: string
}

export interface DeliveryConstantsJson {
  intentKey: string
  queueRetryMs: number
}

export interface DeliveryJobPayloadJson {
  reservationID?: string
  reservationDate?: string
  sessionID?: string
  queueID?: string
  reason: string
}

export interface DeliveryJobJson {
  kind: "turn:observe" | "admission:retry"
  at: number
  payload: DeliveryJobPayloadJson
}

export interface DeliverySchedulePlanJson {
  jobs: DeliveryJobJson[]
}

export interface DeliveryControlResultJson {
  ok: boolean
  status: number
  error?: string
  delivery: "steer" | "interrupt"
  outcome?: "acknowledged" | "ambiguous" | "waiting_for_runtime"
  queue?: { id: string; position: number; depth: number }
  stopRequested?: boolean
  turnID?: string
  consumed?: null
  observedStop?: null
  settled?: boolean
}

export type TurnCancellationResultJson =
  | { ok: true; queuedCleared: boolean }
  | { ok: false; status: number; error?: string }

export type DeliveryRefusalJson = DeliveryControlResultJson | null

export type DeliverySteerTextJson =
  | { proceed: true; guidance: string }
  | { proceed: false; result: DeliveryControlResultJson }

export type DeliverySteerActiveJson =
  | { proceed: true; sessionID: string }
  | { proceed: false; result: DeliveryControlResultJson }

export interface DeliverySteerOutcomeJson {
  result: DeliveryControlResultJson
  event: { type: "steered"; sessionID: string } | null
}

export interface DeliveryStopTextJson {
  text: string | null
}

export type DeliveryDecisionJson =
  | { action: "refuse"; result: DeliveryControlResultJson }
  | { action: "queue" }
  | { action: "interrupt" }

export interface DeliveryInterruptTargetJson {
  turnID?: string
  sessionID: string
  runStartedAt: number | null
  reservationID: string | null
  requestedAt: number
}

export interface DeliveryInterruptIntentJson extends DeliveryInterruptTargetJson {
  status: "requested" | "waiting_for_runtime" | "acknowledged" | "ambiguous"
}

export type DeliveryInterruptDeferJson =
  | { action: "refuse"; result: DeliveryControlResultJson }
  | { action: "continue"; deferred: boolean; intent: DeliveryInterruptIntentJson }

export type DeliveryGateJson =
  | { action: "refuse"; result: DeliveryControlResultJson }
  | { action: "continue" }

export interface DeliveryQueueEnqueuePlanJson {
  kind: "enqueue"
  replace: boolean
  limit: number
  source: "http" | "slack"
  text: string
}

export type DeliveryQueuePlanJson =
  | { kind: "cleared"; patchIdle: boolean }
  | { kind: "full"; depth: number }
  | DeliveryQueueEnqueuePlanJson

export interface DeliveryQueueWriteJson {
  kind: "queued" | "full" | "cleared" | "unchanged"
  queue?: { id: string; position: number; depth: number }
  depth?: number
  patchIdle?: boolean
}

export interface DeliveryQueueEntryJson {
  id: string
  enqueuedAt: number
  turnID: string
  source: "http" | "slack"
  text: string
  idempotencyKey?: string
  slack?: DeliveryQueueSlackTargetJson
  attempts: number
  nextAttemptAt: number
}

export type DeliveryQueueOutcomeJson =
  | { kind: "queued"; queue: { id: string; position: number; depth: number } }
  | { kind: "full"; depth: number }

export type DeliveryQueueWriteCheckJson =
  | { ok: true }
  | { ok: false; result: DeliveryControlResultJson }

export interface DeliveryIntentWaitingJson extends DeliveryInterruptIntentJson {
  status: "waiting_for_runtime"
}

export interface DeliveryInterruptOutcomeJson {
  outcome: "acknowledged" | "ambiguous"
}

export type DeliveryRecordIntentJson =
  | { write: false }
  | { write: true; intent: DeliveryInterruptIntentJson }

export type DeliveryCancelDecisionJson =
  | { action: "respond"; result: TurnCancellationResultJson }
  | { action: "queued" }
  | { action: "stop" }

export type DeliveryCancelRemovedJson =
  | { action: "refuse"; result: TurnCancellationResultJson }
  | { action: "removed_head" }
  | { action: "response"; result: TurnCancellationResultJson }

export interface DeliveryCancelRemovedHeadJson {
  schedule: boolean
  result: TurnCancellationResultJson
}

export type DeliveryClaimDeferredJson =
  | { claim: false }
  | { claim: true; intent: DeliveryInterruptIntentJson }

export const deliveryControlsBackend = {
  deliveryConstants(): DeliveryConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.delivery_constants(p, l, o, ol))
  },
  deliverySchedulePlan(input: unknown): DeliverySchedulePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_schedule_plan(p, l, o, ol))
  },
  deliveryRefusal(input: unknown): DeliveryRefusalJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_refusal(p, l, o, ol))
  },
  deliverySteerText(input: unknown): DeliverySteerTextJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_steer_text(p, l, o, ol))
  },
  deliverySteerActive(input: unknown): DeliverySteerActiveJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_steer_active(p, l, o, ol))
  },
  deliverySteerOutcome(input: unknown): DeliverySteerOutcomeJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_steer_outcome(p, l, o, ol))
  },
  deliveryStopText(input: unknown): DeliveryStopTextJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_stop_text(p, l, o, ol))
  },
  deliveryStopDecision(input: unknown): DeliveryDecisionJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_stop_decision(p, l, o, ol))
  },
  deliveryInterruptTarget(input: unknown): DeliveryInterruptTargetJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_interrupt_target(p, l, o, ol))
  },
  deliveryInterruptDefer(input: unknown): DeliveryInterruptDeferJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_interrupt_defer(p, l, o, ol))
  },
  deliveryPrepareGate(input: unknown): DeliveryGateJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_prepare_gate(p, l, o, ol))
  },
  deliveryPreparePending(input: unknown): DeliveryGateJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_prepare_pending(p, l, o, ol))
  },
  deliveryPrepareMark(input: unknown): DeliveryGateJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_prepare_mark(p, l, o, ol))
  },
  deliveryQueuePlan(input: unknown): DeliveryQueuePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_queue_plan(p, l, o, ol))
  },
  deliveryQueueEntry(input: unknown): DeliveryQueueEntryJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_queue_entry(p, l, o, ol))
  },
  deliveryQueueOutcome(input: unknown): DeliveryQueueOutcomeJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_queue_outcome(p, l, o, ol))
  },
  deliveryQueueWriteCheck(input: unknown): DeliveryQueueWriteCheckJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_queue_write_check(p, l, o, ol))
  },
  deliveryStopQueueResult(input: unknown): DeliveryControlResultJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_stop_queue_result(p, l, o, ol))
  },
  deliveryIntentWaiting(input: unknown): boolean {
    return callJson<boolean>(input, (p, l, o, ol) => wasm.delivery_intent_waiting(p, l, o, ol))
  },
  deliveryInterruptOutcome(input: unknown): DeliveryInterruptOutcomeJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_interrupt_outcome(p, l, o, ol))
  },
  deliveryRecordIntent(input: unknown): DeliveryRecordIntentJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_record_intent(p, l, o, ol))
  },
  deliveryInterruptResponse(input: unknown): DeliveryControlResultJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_interrupt_response(p, l, o, ol))
  },
  deliveryInterruptUnavailable(): DeliveryControlResultJson {
    return callJson({}, (p, l, o, ol) => wasm.delivery_interrupt_unavailable(p, l, o, ol))
  },
  deliveryCancelDecision(input: unknown): DeliveryCancelDecisionJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_cancel_decision(p, l, o, ol))
  },
  deliveryCancelRemoved(input: unknown): DeliveryCancelRemovedJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_cancel_removed(p, l, o, ol))
  },
  deliveryCancelRemovedHead(input: unknown): DeliveryCancelRemovedHeadJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_cancel_removed_head(p, l, o, ol))
  },
  deliveryCancelUnavailable(): TurnCancellationResultJson {
    return callJson({}, (p, l, o, ol) => wasm.delivery_cancel_unavailable(p, l, o, ol))
  },
  deliveryCancelStopResult(input: unknown): TurnCancellationResultJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_cancel_stop_result(p, l, o, ol))
  },
  deliveryClaimDeferred(input: unknown): DeliveryClaimDeferredJson {
    return callJson(input, (p, l, o, ol) => wasm.delivery_claim_deferred(p, l, o, ol))
  },
  deliveryStopMessage(input: unknown): string {
    return callText((p, l, o, ol) => wasm.delivery_stop_message(p, l, o, ol), jsonForBlood(input))
  },
}
