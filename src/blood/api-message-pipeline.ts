import { callDecodedJson } from "./stored-json.js"
import { callOut, wasm, writePair } from "./runtime.js"

export interface MessageResponseJson {
  status: number
  body: Record<string, unknown>
}

export interface MessageErrorResponseJson extends MessageResponseJson {
  ok?: false
}

export interface MessageWorkOrderJson {
  goal: string
  context?: string
  constraints?: string
  acceptanceCriteria?: string
}

export interface MessageBodyJson {
  text: string
  delivery: "queue" | "steer" | "interrupt"
  model?: string
  workOrder?: MessageWorkOrderJson
}

export interface MessageDigestInputJson {
  text: string
  delivery: string
  model?: string
  nativeCheckGrant?: unknown
  workOrder?: MessageWorkOrderJson
}

export type MessageIdentityPlanJson =
  | { ok: false; status: number; body: Record<string, unknown> }
  | {
    ok: true
    body: MessageBodyJson
    hasKey: boolean
    key?: unknown
    route: "revision" | "delivery" | "queue"
    prompt: string
    digestInput: MessageDigestInputJson
    finalPrompt: string
    transport: unknown
  }

export interface MessageMaintenanceGateJson {
  kind: "provider_repair" | "workspace" | "upgrade"
  status: number
  body: Record<string, unknown>
}

export interface MessageMaintenancePlanJson {
  gates: MessageMaintenanceGateJson[]
}

export interface MessageStopOptionsJson {
  requireActive: true
  replaceQueue?: boolean
  idempotencyKey?: string
}

export type MessageDeliveryPlanJson =
  | { mode: "steer"; claim: false }
  | { mode: "steer"; claim: true; topic: string }
  | { mode: "stop"; claim: false; stopOptions: MessageStopOptionsJson }
  | { mode: "stop"; claim: true; topic: string; stopOptions: MessageStopOptionsJson }

export type MessageSettleJson =
  | { action: "none" }
  | { action: "release" | "mark"; topic: string }

export interface MessageDeliveryAfterPlanJson {
  settle: MessageSettleJson
  fetchActiveTurn: boolean
}

export type MessageEffectJson =
  | { type: "finish_local" }
  | { type: "advance_idle" }
  | { type: "abandon" }
  | { type: "resume_dispatched" }
  | { type: "count"; name: string }
  | { type: "log_event"; name: string; fields: Record<string, unknown> }
  | { type: "patch"; patch: Record<string, unknown> }
  | { type: "record_accepted"; outcome: "ambiguous"; baseline?: string }
  | { type: "transition_turn"; turnID: string; patch: Record<string, unknown> }
  | { type: "deliver"; event: { type: "error"; message: string } }

export interface MessageEffectPlanJson {
  effects: MessageEffectJson[]
  response: MessageResponseJson | null
}

export interface MessageResolvedEffectPlanJson {
  effects: MessageEffectJson[]
  response: MessageResponseJson
}

export interface MessageUnknownDispatchEffectsJson {
  effects: MessageEffectJson[]
}

export interface MessageAdmitOutcomeJson {
  action: "refused" | "grant-refusal" | "dispatch" | "queued"
}

export type MessageClaimDecisionJson =
  | { action: "created"; reserveGrant: boolean }
  | { action: "refused" }

export type MessageReplayGateJson =
  | { action: "refused" }
  | { action: "check-grant" }
  | { action: "grant-unavailable"; status: number; body: Record<string, unknown> }

export interface MessageAcceptedResponseJson {
  startStream: boolean
  status: number
  body: Record<string, unknown>
}

export const messagePipelineBackend = {
  messageIdentityPlan(input: unknown): MessageIdentityPlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_identity_plan(p, l, o, ol))
  },
  messageMaintenancePlan(input: unknown): MessageMaintenancePlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_maintenance_plan(p, l, o, ol))
  },
  messageDeliveryPlan(input: unknown): MessageDeliveryPlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_delivery_plan(p, l, o, ol))
  },
  messageDeliveryAfterPlan(input: unknown): MessageDeliveryAfterPlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_delivery_after_plan(p, l, o, ol))
  },
  messageDeliveryResponse(input: unknown): MessageResponseJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_delivery_response(p, l, o, ol))
  },
  messageDuplicateResponse(input: unknown): MessageResponseJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_duplicate_response(p, l, o, ol))
  },
  messageQueuePlan(input: unknown): { action: "replay" | "queued" | "admit" } {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_queue_plan(p, l, o, ol))
  },
  messageQueueResultAction(input: unknown): { action: "refused" | "refusal" | "accepted" } {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_queue_result_action(p, l, o, ol))
  },
  messageEnqueueOptions<TOptions = Record<string, unknown>>(input: unknown): TOptions {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_enqueue_options(p, l, o, ol))
  },
  messageTurn<TReturn = unknown>(input: unknown): TReturn {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_turn(p, l, o, ol))
  },
  messageAdmitOutcome(input: unknown): MessageAdmitOutcomeJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_admit_outcome(p, l, o, ol))
  },
  messageClaimDecision(input: unknown): MessageClaimDecisionJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_claim_decision(p, l, o, ol))
  },
  messageGrantRefusalResponse(input: unknown): MessageResponseJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_grant_refusal_response(p, l, o, ol))
  },
  messageReplayGate(input: unknown): MessageReplayGateJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_replay_gate(p, l, o, ol))
  },
  messageReplayMissingResponse(input: unknown): MessageResponseJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_replay_missing_response(p, l, o, ol))
  },
  messageSessionFailurePlan(input: unknown): MessageEffectPlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_session_failure_plan(p, l, o, ol))
  },
  messageBudgetRefusalPlan(input: unknown): MessageResolvedEffectPlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_budget_refusal_plan(p, l, o, ol))
  },
  messageDispatchFailurePlan(): MessageResolvedEffectPlanJson {
    return callDecodedJson({}, (p, l, o, ol) => wasm.message_dispatch_failure_plan(p, l, o, ol))
  },
  messageUnknownDispatchEffects(input: unknown): MessageUnknownDispatchEffectsJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_unknown_dispatch_effects(p, l, o, ol))
  },
  messageUnknownDispatchResponse(input: unknown): MessageResponseJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_unknown_dispatch_response(p, l, o, ol))
  },
  messageAcceptedResponse(input: unknown): MessageAcceptedResponseJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.message_accepted_response(p, l, o, ol))
  },
}

type PublicRoute = { url: string; record: boolean }
export const ingress: {
  bad: number; forbidden: number; operator: string; intake: string; methodError: string; methodStatus: number
  settings: string; method: string; transport: "http"; routes: [PublicRoute, PublicRoute]
} = JSON.parse(callOut(wasm.public_message_layout))

export function grantAction(browser: boolean, value: unknown) {
  return wasm.public_message_grant(Number(Boolean(browser)), Number(value !== undefined))
}

// Leave the user and message content on the host. The work-order parser
// gets the original goal only after the public envelope passes.
export function publicMessageError(body: Record<string, unknown>, grant: boolean) {
  const { user, idempotencyKey: key, text, delivery = "queue", replaceQueue } = body
  const pair = writePair(typeof key === "string" ? key : "", typeof delivery === "string" ? delivery : "")
  return callOut((out, length) => wasm.public_message_error(
    pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength,
    Number(user === undefined || typeof user === "string"), Number(key === undefined || typeof key === "string"),
    Number(grant), Number(text === undefined), Number(typeof text === "string" && Boolean(text.trim())),
    Number(replaceQueue !== undefined), Number(typeof replaceQueue === "boolean"), out, length,
  ))
}
