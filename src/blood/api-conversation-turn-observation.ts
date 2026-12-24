import { callJson, wasm } from "./runtime.js"

export interface ConversationTurnObservationBusyPlanJson {
  busy: boolean
  delayMs: number
}

export interface ConversationTurnObservationStalePlanJson {
  action: "none" | "settlement" | "timeout"
  freshToolActivity: boolean
  runStartedAt: number | null
}

export interface ConversationTurnObservationSettlementPlanJson {
  log: { event: string; fields: Record<string, unknown> }
  patch: { phase: "running" } | null
  advance: "idle" | null
  stop: boolean
}

export interface ConversationTurnObservationTimeoutRecordJson {
  sessionID?: string | null
  runStartedAt?: number | null
  observedAt: number
}

export interface ConversationTurnObservationTimeoutLogJson {
  event: string
  fields: { conversationID: string; sessionID?: string | null; durationMs?: number }
}

export type ConversationTurnObservationTimeoutPlanJson =
  | {
    report: true
    timeout: ConversationTurnObservationTimeoutRecordJson
    counter: string
    action: "pause"
    pauseMessage: string
    reply: string
    failure: null
  }
  | {
    report: true
    timeout: ConversationTurnObservationTimeoutRecordJson
    counter: string
    action: "finish"
    pauseMessage: null
    reply: string
    failure: { message: string }
  }
  | {
    report: false
    timeout: null
    counter: null
    action: "pause"
    pauseMessage: string
    reply: string
    failure: null
  }
  | {
    report: false
    timeout: null
    counter: null
    action: "finish"
    pauseMessage: null
    reply: string
    failure: { message: string }
  }

export type ConversationTurnObservationSettledOutcomeJson =
  | { action: "stop" }
  | { action: "poll" }

export type ConversationTurnObservationPendingRetryPlanJson =
  | { action: "retry"; rescheduleAt: number }
  | { action: "ordinary"; rescheduleAt: null }

export interface ConversationTurnObservationPollPlanJson {
  rescheduleAt: number
  delayMs: number
  source: "streaming" | "settings"
}

export type ConversationTurnObservationPumpBranchJson =
  | { action: "settled" }
  | { action: "poll" }

export type ConversationTurnObservationRunErrorJson =
  | { action: "ignore" }
  | { action: "throw" }

export const conversationTurnObservationBackend = {
  conversationTurnObservationActiveTurn<T>(input: unknown): T | null {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_active_turn(p, l, o, ol))
  },
  conversationTurnObservationFreshActivity(input: unknown): boolean {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_fresh_activity(p, l, o, ol))
  },
  conversationTurnObservationExpectsOutcome(input: unknown): boolean {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_expects_outcome(p, l, o, ol))
  },
  conversationTurnObservationPayloadFences(input: unknown): boolean {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_payload_fences(p, l, o, ol))
  },
  conversationTurnObservationPayloadStale(input: unknown): boolean {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_payload_stale(p, l, o, ol))
  },
  conversationTurnObservationShouldSkip(input: unknown): boolean {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_should_skip(p, l, o, ol))
  },
  conversationTurnObservationBusyPlan(input: unknown): ConversationTurnObservationBusyPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_busy_plan(p, l, o, ol))
  },
  conversationTurnObservationResumeDispatched(input: unknown): boolean {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_resume_dispatched(p, l, o, ol))
  },
  conversationTurnObservationStalePlan(input: unknown): ConversationTurnObservationStalePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_stale_plan(p, l, o, ol))
  },
  conversationTurnObservationSettlementPlan(input: unknown): ConversationTurnObservationSettlementPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_settlement_plan(p, l, o, ol))
  },
  conversationTurnObservationTimeoutPlan(input: unknown): ConversationTurnObservationTimeoutPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_timeout_plan(p, l, o, ol))
  },
  conversationTurnObservationTimeoutLog(input: unknown): ConversationTurnObservationTimeoutLogJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_timeout_log(p, l, o, ol))
  },
  conversationTurnObservationSettledOutcome(input: unknown): ConversationTurnObservationSettledOutcomeJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_settled_outcome(p, l, o, ol))
  },
  conversationTurnObservationPendingRetryPlan(input: unknown): ConversationTurnObservationPendingRetryPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_pending_retry_plan(p, l, o, ol))
  },
  conversationTurnObservationPollPlan(input: unknown): ConversationTurnObservationPollPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_poll_plan(p, l, o, ol))
  },
  conversationTurnObservationPumpBranch(input: unknown): ConversationTurnObservationPumpBranchJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_pump_branch(p, l, o, ol))
  },
  conversationTurnObservationRunError(input: unknown): ConversationTurnObservationRunErrorJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_run_error(p, l, o, ol))
  },
  conversationTurnObservationStop<T>(input: unknown): T {
    return callJson(input, (p, l, o, ol) => wasm.conversation_turn_observation_stop(p, l, o, ol))
  },
}
