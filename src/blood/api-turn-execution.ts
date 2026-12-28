import { wasm } from "./runtime.js"
import { callDecodedJson } from "./stored-json.js"

export interface TurnExecutionConstantsJson {
  pollMs: number
  observeTimeoutMs: number
  pumpLatchMs: number
  streamTimeoutMs: number
  streamStopWaitMs: number
  deliveryRetryBaseMs: number
  deliveryRetryMaxMs: number
  pausedSettlementPollMs: number
  stalledSettlementMs: number
  deliveryRetryMaxAttempts: number
  announcedFormsLimit: number
  questionSectionChars: number
  questionActionValueLimit: number
  messageNoPublicAnswer: string
  messageTerminalUsageUnavailable: string
  messageUsageContextUnavailable: string
  messageUsageReportFailedPrefix: string
  messageWorkspaceUnverified: string
  messageTimeoutUsageUnavailable: string
  messageReleaseUnacknowledged: string
  messageSettlementPausedPrefix: string
  messageSettlementExpired: string
  messageWorkspaceCheckpointFailed: string
  messagePermissionFailure: string
  messageQuestionFailurePrefix: string
  messageTimedOut: string
  counterPumpLatchExpired: string
}

export interface TurnExecutionStreamEventPlanJson {
  record: boolean
  name: string
  count: number
  pump: boolean
  usageRefresh: boolean
}

export interface TurnExecutionStreamEndPlanJson {
  schedule: boolean
  kind: "turn:observe" | null
  at: number | null
  payload: {
    reservationID?: string
    reservationDate?: string
    sessionID?: string
    reason: string
  } | null
}

export interface TurnExecutionPumpLatchJson {
  blocked: boolean
  expired: boolean
  counter: string | null
}

export interface TurnExecutionPumpPhaseJson {
  action: "advance-idle" | "skip" | "observe"
  sessionID: string | null
}

export interface TurnExecutionContinuationJson {
  emitAssistant: boolean
  event: { type: "assistant"; text: string } | null
  patch: { lastReply: string } | null
  pollPermissions: boolean
  terminal: boolean
}

export interface TurnExecutionPauseLogJson {
  event: string
  fields: Record<string, unknown>
}

export interface TurnExecutionPausePlanJson {
  newlyPaused: boolean
  delay: number
  patch: Record<string, unknown>
  job: {
    kind: "turn:observe"
    at: number
    payload: {
      reservationID?: string
      reservationDate?: string
      sessionID?: string
      reason: string
    }
  }
  count: string | null
  log: TurnExecutionPauseLogJson | null
  event: { type: "error"; message: string } | null
}

export interface TurnExecutionStalledClosePlanJson {
  patch: Record<string, unknown>
  counter: string
  log: TurnExecutionPauseLogJson
  event: { type: "error"; message: string }
}

export interface TurnExecutionSettlePreludeJson {
  completionPatchPresent: boolean
  completionPatch: Record<string, unknown> | null
  completionOutcome: "completed" | "failed"
  terminalAssistantID: string | null
  terminalAssistantPresent: boolean
  hasDispatched: boolean
  hasTerminalUsage: boolean
  pauseTerminalUsage: boolean
  reportFailureBeforePause: boolean
  pauseNoContext: boolean
  pauseMessage: string | null
}

export interface TurnExecutionPublicReplyJson {
  publicReply: string
}

export interface TurnExecutionBudgetReleaseGateJson {
  action: "none" | "pause" | "release"
  pauseMessage: string | null
}

export interface TurnExecutionOutcomePlanJson {
  patch: Record<string, unknown>
  settleTurnRecord: boolean
  failed: boolean
}

export interface TurnExecutionReportFailurePlanJson {
  skip: boolean
  key: string
  event: Record<string, unknown> | null
  eventOptions: { slack: boolean } | null
  patch: Record<string, unknown> | null
}

export interface TurnExecutionSlackReplyPlanJson {
  send: boolean
  event: { type: "assistant"; text: string } | null
  patch: { lastSlackReply: string } | null
}

export interface TurnExecutionSettledEventJson {
  type: "settled"
  turnID?: string
}

export interface TurnExecutionArchiveEventPlanJson {
  event: { type: "error"; message: string } | null
}

export interface TurnExecutionQueueWakePlanJson {
  schedule: boolean
  kind: "admission:retry" | null
  at: number | null
  payload: { queueID?: string; reason: string } | null
}

export interface TurnExecutionTelemetryEventJson {
  event: "turn.settled"
  conversationID: string
  sessionID?: string
  turnID?: string
  durationMs?: number
  result: "settled" | "failed"
  reasonCode: string
}

export interface TurnExecutionTelemetryPlanJson {
  counter: string
  telemetry: TurnExecutionTelemetryEventJson
}

export interface TurnExecutionFormRetryJson {
  attempts: number
  nextAttemptAt: number
}

export interface TurnExecutionFormRetriesJson {
  sessionID: string
  forms: Record<string, TurnExecutionFormRetryJson>
}

export interface TurnExecutionPermissionNotificationPlanJson {
  action: "skip" | "send"
  update: { attempts: number; nextAttemptAt: number } | null
  event: Record<string, unknown> | null
  updateDelivered: { delivered: true; nextAttemptAt: number } | null
}

export interface TurnExecutionFailurePlanJson {
  counter: string
  log: TurnExecutionPauseLogJson
  event: { type: "error"; message: string }
  eventOptions: { slack: false }
}

export interface TurnExecutionQuestionPrepareJson {
  pendingIndices: number[]
  retries: TurnExecutionFormRetriesJson
}

export interface TurnExecutionQuestionPostPlanJson {
  skip: boolean
  method: "chat.postMessage" | null
  body: Record<string, unknown> | null
}

export interface TurnExecutionQuestionRetryPlanJson {
  attempts: number
  nextAttemptAt: number
  retry: TurnExecutionFormRetryJson
}

export interface TurnExecutionQuestionAnnouncedPlanJson {
  patchPresent: boolean
  patch: Record<string, unknown> | null
}

// Only project ordinary state records. Preserve the JSON boundary for custom
// serializers and malformed input so Blood still decides how to handle them.
function stateFields(state: unknown, keys: readonly string[]) {
  if (!state || typeof state !== "object" || "toJSON" in state) return state
  const prototype = Object.getPrototypeOf(state)
  if (prototype !== Object.prototype && prototype !== null) return state
  const fields: Record<string, unknown> = {}
  for (const key of keys) {
    if (Object.prototype.propertyIsEnumerable.call(state, key)) fields[key] = (state as Record<string, unknown>)[key]
  }
  return fields
}

export const turnExecutionBackend = {
  turnExecutionConstants(): TurnExecutionConstantsJson {
    return callDecodedJson({}, (p, l, o, ol) => wasm.turn_execution_constants(p, l, o, ol))
  },
  turnExecutionStreamStartGate(input: { hasOwner: boolean; hasOpenStream: boolean }): boolean {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_stream_start_gate(p, l, o, ol))
  },
  turnExecutionStreamSettingsGate(input: { owned: boolean; settingsPresent: boolean; streaming: boolean }): boolean {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_stream_settings_gate(p, l, o, ol))
  },
  turnExecutionStreamEvent(input: {
    event: string
    data: string
    owned: boolean
    sessionID: string
    seen: Record<string, number>
  }): TurnExecutionStreamEventPlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_stream_event(p, l, o, ol))
  },
  turnExecutionStreamState(input: { ok: boolean; hasBody: boolean; status: number }): { state: string } {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_stream_state(p, l, o, ol))
  },
  turnExecutionStreamEndPlan(input: { state: unknown; sessionID: string; now: number }): TurnExecutionStreamEndPlanJson {
    return callDecodedJson({ ...input, state: stateFields(input.state, ["budgetReservation"]) },
      (p, l, o, ol) => wasm.turn_execution_stream_end_plan(p, l, o, ol))
  },
  turnExecutionPumpLatch(input: { startedAt: number | null; now: number }): TurnExecutionPumpLatchJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_pump_latch(p, l, o, ol))
  },
  turnExecutionPumpPhase(input: { state: unknown }): TurnExecutionPumpPhaseJson {
    return callDecodedJson({ state: stateFields(input.state, ["phase", "sessionID"]) },
      (p, l, o, ol) => wasm.turn_execution_pump_phase(p, l, o, ol))
  },
  turnExecutionObserveSlackGate(input: { slack: unknown }): boolean {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_observe_slack_gate(p, l, o, ol))
  },
  turnExecutionObserveToolGate(input: {
    state: unknown
    sessionID: string
    settled: boolean
    failurePresent: boolean
    toolActivityPresent: boolean
  }): boolean {
    return callDecodedJson({ ...input, state: stateFields(input.state, ["phase", "sessionID", "turnID"]) },
      (p, l, o, ol) => wasm.turn_execution_observe_tool_gate(p, l, o, ol))
  },
  turnExecutionRequestedStopGate(input: { turnID: string | null; turn: unknown }): boolean {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_requested_stop_gate(p, l, o, ol))
  },
  turnExecutionPumpContinuation(input: {
    state: unknown
    observed: { reply: string; settled: boolean; failurePresent: boolean; pending: unknown }
  }): TurnExecutionContinuationJson {
    return callDecodedJson({ ...input, state: stateFields(input.state, ["lastReply"]) },
      (p, l, o, ol) => wasm.turn_execution_pump_continuation(p, l, o, ol))
  },
  turnExecutionStalledSettlement(input: { state: unknown; now: number }): boolean {
    return callDecodedJson({ ...input, state: stateFields(input.state, ["budgetReservation", "runStartedAt"]) },
      (p, l, o, ol) => wasm.turn_execution_stalled_settlement(p, l, o, ol))
  },
  turnExecutionPausePlan(input: {
    state: unknown
    conversationID: string
    message: string
    now: number
  }): TurnExecutionPausePlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_pause_plan(p, l, o, ol))
  },
  turnExecutionStalledClosePlan(input: {
    state: unknown
    conversationID: string
    message: string
    now: number
  }): TurnExecutionStalledClosePlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_stalled_close_plan(p, l, o, ol))
  },
  turnExecutionFinishTracePlan(input: {
    conversationKey: string | null
    state: unknown
    failurePresent: boolean
    reply: string
    now: number
  }): Record<string, string | number | boolean> {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_finish_trace_plan(p, l, o, ol))
  },
  turnExecutionSettlePrelude(input: {
    state: unknown
    currentTurn: unknown[]
    messagesPresent: boolean
    settled: boolean
    failurePresent: boolean
    now: number
  }): TurnExecutionSettlePreludeJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_settle_prelude(p, l, o, ol))
  },
  turnExecutionUsageFailureMessage(input: { error: string }): { message: string } {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_usage_failure_message(p, l, o, ol))
  },
  turnExecutionPublicReply(input: { stopped: boolean; reply: string; failurePresent: boolean }): TurnExecutionPublicReplyJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_public_reply(p, l, o, ol))
  },
  turnExecutionBudgetReleaseGate(input: { state: unknown; failureMessage: string | null }): TurnExecutionBudgetReleaseGateJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_budget_release_gate(p, l, o, ol))
  },
  turnExecutionOutcomePlan(input: { state: unknown; failurePresent: boolean; stopped: boolean }): TurnExecutionOutcomePlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_outcome_plan(p, l, o, ol))
  },
  turnExecutionReportFailurePlan(input: { state: unknown; failure: unknown; stopped: boolean }): TurnExecutionReportFailurePlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_report_failure_plan(p, l, o, ol))
  },
  turnExecutionSlackReplyPlan(input: {
    state: unknown
    hasFinalReply: boolean
    publicReply: string
  }): TurnExecutionSlackReplyPlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_slack_reply_plan(p, l, o, ol))
  },
  turnExecutionSettledEvent(input: { state: unknown }): TurnExecutionSettledEventJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_settled_event(p, l, o, ol))
  },
  turnExecutionArchiveEventPlan(input: { saved: boolean; failurePresent: boolean }): TurnExecutionArchiveEventPlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_archive_event_plan(p, l, o, ol))
  },
  turnExecutionQueueWakePlan(input: { queued: unknown; now: number }): TurnExecutionQueueWakePlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_queue_wake_plan(p, l, o, ol))
  },
  turnExecutionMemoryReviewGate(input: { failurePresent: boolean; messagesPresent: boolean }): boolean {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_memory_review_gate(p, l, o, ol))
  },
  turnExecutionTelemetryPlan(input: {
    state: unknown
    conversationID: string
    failurePresent: boolean
    now: number
  }): TurnExecutionTelemetryPlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_telemetry_plan(p, l, o, ol))
  },
  turnExecutionVerifiedStop(input: { turnID: string | null; turn: unknown }): boolean {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_verified_stop(p, l, o, ol))
  },
  turnExecutionPermissionIds(input: { pending: unknown[] }): string[] {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_permission_ids(p, l, o, ol))
  },
  turnExecutionInspectionGrantGate(input: { turnID: string | null; hasApply: boolean }): boolean {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_inspection_grant_gate(p, l, o, ol))
  },
  turnExecutionInspectionRemaining(input: { applied: boolean[]; pendingLength: number }): number[] {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_inspection_remaining(p, l, o, ol))
  },
  turnExecutionPermissionNotificationPlan(input: {
    state: unknown
    sessionID: string
    request: unknown
    turnID: string | null
    now: number
  }): TurnExecutionPermissionNotificationPlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_permission_notification_plan(p, l, o, ol))
  },
  turnExecutionPermissionFailurePlan(input: { conversationID: string }): TurnExecutionFailurePlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_permission_failure_plan(p, l, o, ol))
  },
  turnExecutionQuestionPrecheck(input: { formCount: number; token: string | null }): boolean {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_question_precheck(p, l, o, ol))
  },
  turnExecutionQuestionStateGate(input: { state: unknown; sessionID: string }): boolean {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_question_state_gate(p, l, o, ol))
  },
  turnExecutionQuestionPrepare(input: {
    state: unknown
    sessionID: string
    forms: unknown[]
    saved: unknown
  }): TurnExecutionQuestionPrepareJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_question_prepare(p, l, o, ol))
  },
  turnExecutionQuestionPostPlan(input: {
    form: unknown
    state: unknown
    key: string
    sessionID: string
    retry: unknown
    now: number
  }): TurnExecutionQuestionPostPlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_question_post_plan(p, l, o, ol))
  },
  turnExecutionQuestionRetryPlan(input: { retry: unknown; now: number }): TurnExecutionQuestionRetryPlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_question_retry_plan(p, l, o, ol))
  },
  turnExecutionQuestionFailurePlan(input: { conversationID: string; error: string }): TurnExecutionFailurePlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_question_failure_plan(p, l, o, ol))
  },
  turnExecutionQuestionAnnouncedPlan(input: {
    state: unknown
    sessionID: string
    formID: string
  }): TurnExecutionQuestionAnnouncedPlanJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.turn_execution_question_announced_plan(p, l, o, ol))
  },
}
