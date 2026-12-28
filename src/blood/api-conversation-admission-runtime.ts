import { wasm } from "./runtime.js"
import {
  callAdmissionJson,
  type AdmissionJobJson,
  type AdmissionJobPayloadJson,
  type AdmissionSlackPostJson,
  type AdmissionTelemetryJson,
} from "./api-conversation-admissions.js"

export interface AdmissionReservationJson {
  reservationID: string
  date?: string
  dispatched: boolean
}

export interface AdmissionAttemptJson {
  disposition: "committed" | "not-started" | "failed" | "unknown"
  retained?: AdmissionReservationJson
  detail: string
}

export type AdmissionFailureDecisionJson =
  | { action: "finish"; reason: "model_unavailable"; attempts: number }
  | { action: "block_revision"; code: string }
  | { action: "capacity"; delayMs: number; updates: { lastError: string }; reason: string; telemetry: AdmissionTelemetryJson }
  | { action: "retry"; delayMs: number; updates: { attempts: number; lastError: string }; reason: string }
  | { action: "fail_session"; attempts: number }

export interface AdmissionFinishFailedPlanJson {
  failReason: "model_unavailable" | "session_start_retry_limit"
  wakeReason: string
  count: string
  telemetry: AdmissionTelemetryJson
  event: { type: "error"; message: string }
  eventOptions: { slack: false }
  slackPost: AdmissionSlackPostJson | null
}

export type AdmissionFailureGateJson =
  | { action: "block_automation"; reason: "session_unavailable" }
  | { action: "block_revision"; code: string }

export type AdmissionReconcileStartJson =
  | { action: "finished"; attempt: AdmissionAttemptJson }
  | { action: "release" | "local"; hold: AdmissionReservationJson }

export type AdmissionReconcileLocalJson = { action: "finished"; attempt: AdmissionAttemptJson } | { action: "acquire" }

export type AdmissionClassifyAcquiredJson =
  | { action: "attempt"; attempt: AdmissionAttemptJson }
  | { action: "release"; reservation: AdmissionReservationJson }

export type AdmissionAutomationBlockPlanJson =
  | { action: "retry"; delayMs: number; updates: { lastError: string }; reason: string }
  | { action: "cleanup" }

export type AdmissionAutomationBlockEntryJson = { action: "return" } | { action: "reconcile"; runID: string }

export type AdmissionAutomationBlockTurnJson =
  | { transition: true; turnID: string }
  | { transition: false }

export interface AdmissionAutomationBlockAdvanceJson {
  phase: "queued" | "idle"
  wakeReason: string
}

export type AdmissionBudgetDeniedDecisionJson = { action: "block_automation"; reason: "budget_denied" } | { action: "retry" }

export interface AdmissionBudgetDeniedRetryPlanJson {
  retryAt: number
  updates: { lastError: string }
  reason: string
  slackPost: AdmissionSlackPostJson | null
}

export type AdmissionReserveDecisionJson =
  | { action: "denied"; message: string }
  | {
    action: "retry_budget"
    delayMs: number
    updates: { lastError?: string }
    reason: string
    slackPost: AdmissionSlackPostJson | null
  }
  | { action: "already_dispatched"; slackPost: AdmissionSlackPostJson | null }
  | { action: "granted"; reservation: AdmissionReservationJson }

export type AdmissionAfterMarkerPlanJson =
  | { action: "scope_changed" }
  | { action: "marker_retry"; delayMs: number; updates: { lastError: string }; reason: string }
  | { action: "prompt"; wakeReason: string }

export interface AdmissionDispatchAmbiguousPlanJson {
  dispatchOutcome: "ambiguous"
  count: string
  telemetry: AdmissionTelemetryJson
  event: { type: "error"; message: string }
  slackPost: AdmissionSlackPostJson | null
}

export interface AdmissionDispatchSuccessPlanJson {
  dispatchOutcome: "acknowledged"
  count: string
  telemetry: AdmissionTelemetryJson
}

export interface AdmissionBookkeepingFailurePlanJson {
  telemetry: AdmissionTelemetryJson
  patch: Record<string, unknown>
}

export type AdmissionAcceptedSettledPlanJson = { emit: false } | { emit: true; telemetry: AdmissionTelemetryJson }

export type AdmissionResumeWakePlanJson =
  | { schedule: false }
  | { schedule: true; kind: "recovery:wake"; delayMs: number; payload: AdmissionJobPayloadJson }

export type AdmissionStartRunTimePlanJson = { action: "now" } | { action: "use"; value: number }

interface AdmissionStartRunBaseJson {
  patch: Record<string, unknown>
  advance: "running"
  fallbackPatch: { phase: "running" }
  job: { kind: "turn:observe"; delayMs: number; payload: AdmissionJobPayloadJson }
}

export type AdmissionStartRunPlanJson =
  | (AdmissionStartRunBaseJson & { hasTurn: false })
  | (AdmissionStartRunBaseJson & {
    hasTurn: true
    turnID: string
    turnPatch: { state: "running"; startedAt: number; sessionID?: string }
  })

export type AdmissionQueuedSessionPlanJson<TRevision = unknown> =
  | { action: "resume"; sessionID: string; revision: TRevision; verify: true; model?: string }
  | {
    action: "ensure"
    text: string
    transport: "http" | "slack"
    slack?: { channel: string; replyTs?: string }
    model?: string
    revision?: TRevision
    verify: false
  }

export type AdmissionClaimHeadEligibleJson = { action: "none" } | { action: "check-time"; queued: unknown }

export type AdmissionClaimHeadTimeJson =
  | { action: "none" }
  | { action: "claim"; queued: unknown; advance: "admitting" }

export const conversationAdmissionRuntimeBackend = {
  admissionClaimRecoveryBlocked(input: unknown): boolean {
    return callAdmissionJson<boolean>(input, (p, l, o, ol) => wasm.admission_claim_recovery_blocked(p, l, o, ol))
  },
  admissionClaimUpgradeBlocked(input: unknown): boolean {
    return callAdmissionJson<boolean>(input, (p, l, o, ol) => wasm.admission_claim_upgrade_blocked(p, l, o, ol))
  },
  admissionClaimMaintenanceBlocked(input: unknown): boolean {
    return callAdmissionJson<boolean>(input, (p, l, o, ol) => wasm.admission_claim_maintenance_blocked(p, l, o, ol))
  },
  admissionClaimStateBlocked(input: unknown): boolean {
    return callAdmissionJson<boolean>(input, (p, l, o, ol) => wasm.admission_claim_state_blocked(p, l, o, ol))
  },
  admissionClaimStartPlan(input: unknown): {
    patch: Record<string, unknown>
    job: AdmissionJobJson
    telemetry: AdmissionTelemetryJson
  } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_claim_start_plan(p, l, o, ol))
  },
  admissionDrainBlocked(input: unknown): boolean {
    return callAdmissionJson<boolean>(input, (p, l, o, ol) => wasm.admission_drain_blocked(p, l, o, ol))
  },
  admissionDrainTelemetry(input: unknown = {}): AdmissionTelemetryJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_drain_telemetry(p, l, o, ol))
  },
  admissionClaimHeadEligible(input: unknown): AdmissionClaimHeadEligibleJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_claim_head_eligible(p, l, o, ol))
  },
  admissionClaimHeadTime(input: unknown): AdmissionClaimHeadTimeJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_claim_head_time(p, l, o, ol))
  },
  admissionQueuedTurnPlan(input: unknown): { fetch: false } | { fetch: true; turnID: string } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_queued_turn_plan(p, l, o, ol))
  },
  admissionQueuedSessionPlan<TRevision = unknown>(input: unknown): AdmissionQueuedSessionPlanJson<TRevision> {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_queued_session_plan(p, l, o, ol))
  },
  admissionSessionFailureDecision(input: unknown): AdmissionFailureDecisionJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_session_failure_decision(p, l, o, ol))
  },
  admissionFinishFailedPlan(input: unknown): AdmissionFinishFailedPlanJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_finish_failed_plan(p, l, o, ol))
  },
  admissionFailureGate(input: unknown): AdmissionFailureGateJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_failure_gate(p, l, o, ol))
  },
  admissionReleaseRevisionGate(input: unknown): { action: "skip" } | {
    action: "release"
    reservation: AdmissionReservationJson
  } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_release_revision_gate(p, l, o, ol))
  },
  admissionAutomationBlockEntry(input: unknown): AdmissionAutomationBlockEntryJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_automation_block_entry(p, l, o, ol))
  },
  admissionAutomationVerifyDefault(input: unknown): { outcome: "scope_changed" | "repository_unavailable" } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_automation_verify_default(p, l, o, ol))
  },
  admissionReconcileStart(input: unknown): AdmissionReconcileStartJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_reconcile_start(p, l, o, ol))
  },
  admissionReconcileReleased(input: unknown): { action: "finished"; attempt: AdmissionAttemptJson } | { action: "local" } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_reconcile_released(p, l, o, ol))
  },
  admissionReconcileLocal(input: unknown): AdmissionReconcileLocalJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_reconcile_local(p, l, o, ol))
  },
  admissionClassifyAcquiredPre(input: unknown): AdmissionClassifyAcquiredJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_classify_acquired_pre(p, l, o, ol))
  },
  admissionClassifyGranted(input: unknown): AdmissionAttemptJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_classify_granted(p, l, o, ol))
  },
  admissionAutomationBlockPlan(input: unknown): AdmissionAutomationBlockPlanJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_automation_block_plan(p, l, o, ol))
  },
  admissionAutomationBlockTurn(input: unknown): AdmissionAutomationBlockTurnJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_automation_block_turn(p, l, o, ol))
  },
  admissionFailedTurnPatch(input: unknown): { state: "failed"; finishedAt: number } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_failed_turn_patch(p, l, o, ol))
  },
  admissionAutomationBlockAdvance(input: unknown): AdmissionAutomationBlockAdvanceJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_automation_block_advance(p, l, o, ol))
  },
  admissionBudgetDeniedDecision(input: unknown): AdmissionBudgetDeniedDecisionJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_budget_denied_decision(p, l, o, ol))
  },
  admissionBudgetDeniedRetryPlan(input: unknown): AdmissionBudgetDeniedRetryPlanJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_budget_denied_retry_plan(p, l, o, ol))
  },
  admissionReserveDecision(input: unknown): AdmissionReserveDecisionJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_reserve_decision(p, l, o, ol))
  },
  admissionAfterMarkerPlan(input: unknown): AdmissionAfterMarkerPlanJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_after_marker_plan(p, l, o, ol))
  },
  admissionDispatchAmbiguousPlan(input: unknown): AdmissionDispatchAmbiguousPlanJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_dispatch_ambiguous_plan(p, l, o, ol))
  },
  admissionDispatchSuccessPlan(input: unknown): AdmissionDispatchSuccessPlanJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_dispatch_success_plan(p, l, o, ol))
  },
  admissionMarkAutomationDecision(input: unknown): { action: "mark" | "scope_changed" } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_mark_automation_decision(p, l, o, ol))
  },
  admissionBookkeepingFailurePlan(input: unknown): AdmissionBookkeepingFailurePlanJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_bookkeeping_failure_plan(p, l, o, ol))
  },
  admissionBookkeepingRecoveryPlan(input: unknown): AdmissionJobJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_bookkeeping_recovery_plan(p, l, o, ol))
  },
  admissionAcceptedSettledPlan(input: unknown): AdmissionAcceptedSettledPlanJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_accepted_settled_plan(p, l, o, ol))
  },
  admissionResumeDispatchedAdvance(input: unknown = {}): { advance: "running"; fallbackPatch: { phase: "running" } } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_resume_dispatched_advance(p, l, o, ol))
  },
  admissionResumeDispatchedWakePlan(input: unknown): AdmissionResumeWakePlanJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_resume_dispatched_wake_plan(p, l, o, ol))
  },
  admissionStartRunTimePlan(input: unknown): AdmissionStartRunTimePlanJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_start_run_time_plan(p, l, o, ol))
  },
  admissionStartRunPlan(input: unknown): AdmissionStartRunPlanJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_start_run_plan(p, l, o, ol))
  },
  admissionTurnStartedTelemetry(input: unknown): AdmissionTelemetryJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_turn_started_telemetry(p, l, o, ol))
  },
}