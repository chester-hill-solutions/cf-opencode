import { callJson, wasm } from "./runtime.js"
import { callBoolJson, callDecodedJson } from "./stored-json.js"

export interface ControlPlaneConstantsJson {
  permissionFeedbackMax: number
  deniedFeedback: string
  repositoryInspection: string
  allowRepositoryInspection: string
  useRepositoryTools: string
  formCompletionPollMs: number
  formCancelMessage: string
  upgradePendingReplyMessage: string
}

export interface ControlPlaneDenialFeedbackJson {
  present: boolean
  message: string
}

export interface ControlPlaneAnswerInputJson {
  ok: boolean
  kind: "" | "permission" | "question" | "repository_inspection"
  decision: string
  turnIDPresent: boolean
  turnID: string
  messagePresent: boolean
  message: string
  answerPresent: boolean
  answer: unknown
}

export interface ControlPlaneAnswerPlanJson {
  action: "stale" | "invalid" | "missing_turn" | "permission" | "question" | "repository_inspection"
  status: number
  body: { error: string } | null
  sessionID: string
  turnIDPresent: boolean
  turnID: string
  decision: string
  messagePresent: boolean
  message: string
  answerPresent: boolean
  answer: unknown
}

export interface ControlPlaneResponsePlanJson<T = unknown> {
  status: number
  body: T
}

export interface ControlPlaneGateJson {
  ok: boolean
  code: string
  message: string
}

export interface ControlPlaneAccessJson {
  mode: "warm" | "prepare"
}

export interface ControlPlaneQuestionsPrecheckJson {
  action: "empty" | "read"
  status: number
  body: { questions: never[] } | null
  sessionID: string
}

export interface ControlPlaneBlockedPlanJson {
  blocked: boolean
  status: number
  body: { error: string } | null
}

export interface ControlPlaneIndexJson {
  index: number
}

export interface ControlPlaneSlackFormPlanJson {
  action: "error" | "reply"
  status: number
  body: { error: string } | null
  error: string
  answerPresent: boolean
  answer: unknown
}

export type ControlPlaneTelemetryEvent =
  | "permission.resolved"
  | "permission.reply.blocked"
  | "permission.reply.failed"

export type ControlPlaneTelemetryResult = "approved" | "denied" | "blocked" | "failed"

export interface ControlPlaneTelemetryJson {
  event: ControlPlaneTelemetryEvent
  result: ControlPlaneTelemetryResult
  reasonCode?: string
}

export interface ControlPlaneTelemetryPlanJson {
  status: number
  body: { ok?: boolean; error: string }
  telemetry: ControlPlaneTelemetryJson | null
}

export interface ControlPlaneFallbackJson {
  ok: boolean
  sessionID: string
}

export interface ControlPlanePermissionOwnerJson extends ControlPlaneGateJson {
  sessionID: string
}

export interface ControlPlaneDecisionJson {
  ok: boolean
  status: number
  body: { error: string } | null
}

export interface ControlPlanePermissionLivePlanJson {
  action: "respond" | "reply"
  status: number
  body: { error: string } | null
  messagePresent: boolean
  message: string
  telemetry: ControlPlaneTelemetryJson | null
}

export interface ControlPlanePermissionErrorPlanJson {
  action: "clear" | "fail"
  status: number
  body: { error: string }
  telemetry: ControlPlaneTelemetryJson | null
}

export interface ControlPlanePermissionGateJson {
  blocked: boolean
  status: number
  body: { error: string } | null
  telemetry: ControlPlaneTelemetryJson | null
}

export interface ControlPlaneScopedResultJson {
  ok: boolean
  success: ControlPlaneResponsePlanJson<{ ok: true }> | null
  telemetry: ControlPlaneTelemetryJson
}

export interface ControlPlaneRepositoryTurnJson {
  turnID: string
}

export interface ControlPlaneUpgradeGateJson {
  blocked: boolean
  message: string
}

export interface ControlPlaneReplyFormPlanJson {
  ok: boolean
  conflict: "" | "not_pending"
  message: string
  action: "" | "reply" | "cancel"
  cancelMessage: string
}

export interface ControlPlaneObservationPayloadJson {
  reservationID?: string
  reservationDate?: string
  sessionID: string
  reason: string
}

export interface ControlPlaneObservationPlanJson {
  delayMs: number
  payload: ControlPlaneObservationPayloadJson
}

export const controlPlaneBackend = {
  controlPlaneConstants(): ControlPlaneConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.control_plane_constants(p, l, o, ol))
  },
  controlPlaneBlockingPhase(phase: unknown): boolean {
    return callBoolJson({ phase }, wasm.control_plane_blocking_phase)
  },
  controlPlaneDenialFeedback(message: unknown): ControlPlaneDenialFeedbackJson {
    return callJson({ message }, (p, l, o, ol) => wasm.control_plane_denial_feedback(p, l, o, ol))
  },
  controlPlaneAnswerInput(body: unknown): ControlPlaneAnswerInputJson {
    return callJson({ body: body === undefined ? null : body }, (p, l, o, ol) => wasm.control_plane_answer_input(p, l, o, ol))
  },
  controlPlaneAnswerPlan(state: unknown, body: unknown): ControlPlaneAnswerPlanJson {
    return callJson({ state, body: body === undefined ? null : body }, (p, l, o, ol) => wasm.control_plane_answer_plan(p, l, o, ol))
  },
  controlPlaneAnswerError(input: {
    conflict: string | null
    secretField: boolean
    formNotFound: boolean
    formAlreadySettled: boolean
    permissionNotFound: boolean
    formInvalidAnswer: boolean
  }): ControlPlaneResponsePlanJson<{ error: string }> {
    return callJson(input, (p, l, o, ol) => wasm.control_plane_answer_error(p, l, o, ol))
  },
  controlPlaneOwnerGate(state: unknown, owner: unknown): ControlPlaneGateJson {
    return callJson({ state, owner }, (p, l, o, ol) => wasm.control_plane_owner_gate(p, l, o, ol))
  },
  controlPlanePendingForm(sessionID: string, form: unknown): boolean {
    return callBoolJson({ sessionID, form }, wasm.control_plane_pending_form)
  },
  controlPlanePendingFormsAccess(access: string): ControlPlaneAccessJson {
    return callJson({ access }, (p, l, o, ol) => wasm.control_plane_pending_forms_access(p, l, o, ol))
  },
  controlPlaneQuestionsPrecheck(state: unknown): ControlPlaneQuestionsPrecheckJson {
    return callJson({ state }, (p, l, o, ol) => wasm.control_plane_questions_precheck(p, l, o, ol))
  },
  controlPlaneQuestionsPlan(input: {
    initial: unknown
    current: unknown
    forms: unknown[]
    permissions: unknown[]
  }): ControlPlaneResponsePlanJson<unknown> {
    return callJson(input, (p, l, o, ol) => wasm.control_plane_questions_plan(p, l, o, ol))
  },
  controlPlaneQuestionsUnavailable(): ControlPlaneResponsePlanJson<{ error: string }> {
    return callJson({}, (p, l, o, ol) => wasm.control_plane_questions_unavailable(p, l, o, ol))
  },
  controlPlaneSlackInputGate(input: { pendingUpgrade: boolean; input: unknown }): ControlPlaneBlockedPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.control_plane_slack_input_gate(p, l, o, ol))
  },
  controlPlaneSlackBlocked(input: { pendingUpgrade: boolean; input: unknown; state: unknown }): ControlPlaneBlockedPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.control_plane_slack_blocked(p, l, o, ol))
  },
  controlPlaneSlackCancel(input: unknown): boolean {
    return callBoolJson({ input }, wasm.control_plane_slack_cancel)
  },
  controlPlaneSlackFormIndex(forms: unknown[], formID: unknown): ControlPlaneIndexJson {
    return callJson({ forms, formID }, (p, l, o, ol) => wasm.control_plane_slack_form_index(p, l, o, ol))
  },
  controlPlaneSlackFormPlan(form: unknown, input: unknown): ControlPlaneSlackFormPlanJson {
    return callJson({ form: form ?? null, input }, (p, l, o, ol) => wasm.control_plane_slack_form_plan(p, l, o, ol))
  },
  controlPlaneSlackCatchPlan(message: string): ControlPlaneResponsePlanJson<{ error: string }> {
    return callJson({ message }, (p, l, o, ol) => wasm.control_plane_slack_catch_plan(p, l, o, ol))
  },
  controlPlanePermissionScoped(decision: unknown): boolean {
    return callBoolJson({ decision }, wasm.control_plane_permission_scoped)
  },
  controlPlanePermissionUnknown(): ControlPlaneTelemetryPlanJson {
    return callJson({}, (p, l, o, ol) => wasm.control_plane_permission_unknown(p, l, o, ol))
  },
  controlPlanePermissionFallback(peeked: string | null | undefined, inputSessionID: string | null | undefined): ControlPlaneFallbackJson {
    return callJson({ peeked: peeked ?? null, inputSessionID: inputSessionID ?? null },
      (p, l, o, ol) => wasm.control_plane_permission_fallback(p, l, o, ol))
  },
  controlPlanePermissionOwnerSession(state: unknown, owner: unknown, requestID: unknown): ControlPlanePermissionOwnerJson {
    return callJson({ state, owner, requestID }, (p, l, o, ol) => wasm.control_plane_permission_owner_session(p, l, o, ol))
  },
  controlPlanePermissionReplyDecision(decision: unknown): ControlPlaneDecisionJson {
    return callJson({ decision }, (p, l, o, ol) => wasm.control_plane_permission_reply_decision(p, l, o, ol))
  },
  controlPlanePermissionLivePlan(input: {
    decision: string
    message: unknown
    requestID: string
    sessionID: string
    live: unknown
  }): ControlPlanePermissionLivePlanJson {
    return callJson({ ...input, message: input.message === undefined ? null : input.message, live: input.live ?? null },
      (p, l, o, ol) => wasm.control_plane_permission_live_plan(p, l, o, ol))
  },
  controlPlanePermissionErrorPlan(input: {
    permissionNotFound: boolean
    errorRequestIDPresent: boolean
    errorRequestID: string
    requestID: string
  }): ControlPlanePermissionErrorPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.control_plane_permission_error_plan(p, l, o, ol))
  },
  controlPlanePermissionGenericGate(pendingUpgrade: boolean): ControlPlanePermissionGateJson {
    return callJson({ pendingUpgrade }, (p, l, o, ol) => wasm.control_plane_permission_generic_gate(p, l, o, ol))
  },
  controlPlanePermissionScopedResult(ok: boolean): ControlPlaneScopedResultJson {
    return callJson({ ok }, (p, l, o, ol) => wasm.control_plane_permission_scoped_result(p, l, o, ol))
  },
  controlPlanePermissionResolvedTelemetry(decision: unknown): ControlPlaneTelemetryJson {
    return callJson({ decision }, (p, l, o, ol) => wasm.control_plane_permission_resolved_telemetry(p, l, o, ol))
  },
  controlPlanePermissionClearFailed(): ControlPlaneTelemetryJson {
    return callJson({}, (p, l, o, ol) => wasm.control_plane_permission_clear_failed(p, l, o, ol))
  },
  controlPlaneRepositoryTurnID(state: unknown): ControlPlaneRepositoryTurnJson {
    return callJson({ state }, (p, l, o, ol) => wasm.control_plane_repository_turn_id(p, l, o, ol))
  },
  controlPlaneReplyUpgradeGate(pendingUpgrade: boolean): ControlPlaneUpgradeGateJson {
    return callJson({ pendingUpgrade }, (p, l, o, ol) => wasm.control_plane_reply_upgrade_gate(p, l, o, ol))
  },
  controlPlaneReplyFormPlan(sessionID: string, form: unknown, answer: unknown): ControlPlaneReplyFormPlanJson {
    return callJson({ sessionID, form, answer: answer === undefined ? null : answer },
      (p, l, o, ol) => wasm.control_plane_reply_form_plan(p, l, o, ol))
  },
  controlPlaneFormObservationPlan(state: unknown, sessionID: string): ControlPlaneObservationPlanJson {
    return callDecodedJson<ControlPlaneObservationPlanJson>({ state, sessionID },
      (p, l, o, ol) => wasm.control_plane_form_observation_plan(p, l, o, ol))
  },
  controlPlaneOkResponse(): ControlPlaneResponsePlanJson<{ ok: true }> {
    return callJson({}, (p, l, o, ol) => wasm.control_plane_ok_response(p, l, o, ol))
  },
}