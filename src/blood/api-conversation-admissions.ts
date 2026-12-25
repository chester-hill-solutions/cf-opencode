import { wasm } from "./runtime.js"
import { callDecodedJson } from "./undefined-json.js"

export interface AdmissionSlackTargetJson {
  channel: string
  replyTs?: string
}

export type AdmissionOutcomeJson =
  | { kind: "enqueued"; id: string; position: number; depth: number; limit: number; duplicate?: boolean; turn?: unknown }
  | { kind: "replayed"; turn: unknown }
  | { kind: "conflict"; turnID: string }
  | { kind: "expired" }
  | { kind: "queue_full" | "admission_in_progress"; depth: number; limit: number }
  | { kind: "unavailable"; message: string }

export type AdmissionTelemetryEventJson =
  | "admission.started"
  | "admission.settled"
  | "queue.enqueued"
  | "queue.capacity"
  | "queue.failed"
  | "queue.dispatch_ambiguous"
  | "queue.drained"
  | "turn.started"
  | "turn.start.failed"

export type AdmissionTelemetryResultJson = "started" | "scheduled" | "settled" | "succeeded" | "failed"

export interface AdmissionTelemetryJson {
  event: AdmissionTelemetryEventJson
  sessionID?: string
  turnID?: string
  attempt?: number
  result?: AdmissionTelemetryResultJson
  reasonCode?: string
}

export type AdmissionJobKindJson = "recovery:wake" | "admission:retry" | "turn:observe"

export interface AdmissionJobPayloadJson {
  admissionID?: string
  queueID?: string
  reservationID?: string
  reservationDate?: string
  sessionID?: string
  reason: string
}

export interface AdmissionJobJson {
  kind: AdmissionJobKindJson
  at: number
  payload: AdmissionJobPayloadJson
}

export type AdmissionNoticeBlocksJson = Array<
  | { type: "section"; text: { type: "mrkdwn"; text: string } }
  | { type: "context"; elements: [{ type: "plain_text"; text: string }] }
>

export interface AdmissionQueueNoticeJson {
  text: string
  blocks: AdmissionNoticeBlocksJson
}

export interface AdmissionSlackPostJson {
  channel: string
  text: string
  replyTs?: string
}

export interface AdmissionBranchPatchJson {
  branchTask: { bindingID: string; turnID: string; digest: string }
}

export const callAdmissionJson = callDecodedJson

export const conversationAdmissionsBackend = {
  admissionIsBusyPhase(input: unknown): boolean {
    return callAdmissionJson<boolean>(input, (p, l, o, ol) => wasm.admission_is_busy_phase(p, l, o, ol))
  },
  admissionExistingBranch<TOutcome = AdmissionOutcomeJson>(input: unknown): TOutcome | null {
    return callAdmissionJson<TOutcome | null>(input, (p, l, o, ol) => wasm.admission_existing_branch(p, l, o, ol))
  },
  admissionEnqueueGate(input: unknown): { action: "continue" | "check-upgrade" } | { action: "unavailable"; outcome: AdmissionOutcomeJson } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_enqueue_gate(p, l, o, ol))
  },
  admissionEnqueuePrepare<TEntry = Record<string, unknown>>(input: unknown): {
    plan: { nextAttemptAt: number; queueLimit: number }
    entry: TEntry
  } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_enqueue_prepare(p, l, o, ol))
  },
  admissionEnqueueBlockedGate<TOutcome = AdmissionOutcomeJson>(input: unknown): {
    action: "continue" | "need-state"
  } | { action: "outcome"; outcome: TOutcome } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_enqueue_blocked_gate(p, l, o, ol))
  },
  admissionEnqueueBlockedState<TOutcome = AdmissionOutcomeJson>(input: unknown): TOutcome {
    return callAdmissionJson<TOutcome>(input, (p, l, o, ol) => wasm.admission_enqueue_blocked_state(p, l, o, ol))
  },
  admissionBranchGate<TOutcome = AdmissionOutcomeJson>(input: unknown): {
    action: "outcome"
    outcome: TOutcome
  } | { action: "continue"; patch: AdmissionBranchPatchJson } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_branch_gate(p, l, o, ol))
  },
  admissionWaitingGate(input: unknown): boolean {
    return callAdmissionJson<boolean>(input, (p, l, o, ol) => wasm.admission_waiting_gate(p, l, o, ol))
  },
  admissionBranchRequest(input: unknown): boolean {
    return callAdmissionJson<boolean>(input, (p, l, o, ol) => wasm.admission_branch_request(p, l, o, ol))
  },
  admissionWaitingDecision<TOutcome = AdmissionOutcomeJson>(input: unknown): TOutcome | null {
    return callAdmissionJson<TOutcome | null>(input, (p, l, o, ol) => wasm.admission_waiting_decision(p, l, o, ol))
  },
  admissionBeginPlan<TTurn = Record<string, unknown>>(input: unknown): { action: "store" } | { action: "begin"; turn: TTurn } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_begin_plan(p, l, o, ol))
  },
  admissionStoreJob(input: unknown): { job: AdmissionJobJson | null } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_store_job(p, l, o, ol))
  },
  admissionBeginGate<TOutcome = AdmissionOutcomeJson>(input: unknown): {
    action: "return"
    outcome: TOutcome
  } | { action: "store" } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_begin_gate(p, l, o, ol))
  },
  admissionBeginAfterStore<TOutcome = AdmissionOutcomeJson>(input: unknown): {
    action: "abandon" | "complete"
    outcome: TOutcome
  } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_begin_after_store(p, l, o, ol))
  },
  admissionAcceptedEffect(input: unknown): { announce: false } | {
    announce: true
    position: number
    count: string
    telemetry: AdmissionTelemetryJson
  } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_accepted_effect(p, l, o, ol))
  },
  admissionQueuedNotice(input: unknown): AdmissionQueueNoticeJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_queued_notice(p, l, o, ol))
  },
  admissionScheduleRetryPlan<TUpdates = Record<string, unknown>>(input: unknown): {
    updates: TUpdates
    advance: "queued"
    job: AdmissionJobJson
  } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_schedule_retry_plan(p, l, o, ol))
  },
  admissionWakeHeadTarget(input: unknown): { action: "none" } | {
    action: "schedule"
    queueID?: string
    nextAttemptAt: number
    reason: string
  } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_wake_head_target(p, l, o, ol))
  },
  admissionWakeHeadPlan(input: unknown): AdmissionJobJson {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_wake_head_plan(p, l, o, ol))
  },
  admissionBlockRevisionPlan(input: unknown): { telemetry: AdmissionTelemetryJson; wakeReason: string } {
    return callAdmissionJson(input, (p, l, o, ol) => wasm.admission_block_revision_plan(p, l, o, ol))
  },
}