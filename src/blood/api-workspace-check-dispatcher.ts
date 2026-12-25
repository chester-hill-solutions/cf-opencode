import { callJson, callOut, wasm } from "./runtime.js"
import { callFlag } from "./undefined-json.js"

export interface WorkspaceCheckGateJson {
  ok: boolean
  code: string
  status: number
}

export interface WorkspaceCheckReplyJson {
  status: number
  cacheControl: string
  body: string
}

export type WorkspaceCheckReceiptUsageSampleJson =
  | { state: "pending" }
  | { state: "not_started" }
  | { state: "measured"; startedAt: number; stoppedAt: number; machineIdentitySHA256: string; receiptSHA256: string }

export interface WorkspaceCheckPendingItemJson {
  conversationKey: string
  requestID: string
  imageID: string
  queuedAt: number
  status: "queued" | "claimed"
  attemptID: string | null
  collectorID: string | null
  claimRequestID: string | null
}

export interface WorkspaceCheckAttemptFindJson {
  found: boolean
  index: number
  gate: WorkspaceCheckGateJson
}

export interface WorkspaceCheckCompletionStateJson {
  action: string
  reschedule: boolean
  gate: WorkspaceCheckGateJson
}

export interface WorkspaceCheckReconcileStatePlanJson {
  gate: WorkspaceCheckGateJson
  reconciled: boolean
  cleanupReconciledAt: number | null
}

export interface WorkspaceCheckBindingPlanJson {
  required: boolean
  gate: WorkspaceCheckGateJson
}

export interface WorkspaceCheckQueueSourcePlanJson {
  action: string
  gate: WorkspaceCheckGateJson
}

export interface WorkspaceCheckNotifyAttemptJson {
  attempts: number
  nextAttemptAt: number
}

export interface WorkspaceCheckNotifyRowJson {
  eligible: boolean
  nextAttemptAt: number
}

export interface WorkspaceCheckNotifyMessageJson {
  eligible: boolean
  text: string
}

export interface WorkspaceCheckNotifyDeliveryJson {
  update: boolean
  row: unknown
}

export interface WorkspaceCheckNotifyResultJson {
  hasReschedule: boolean
  rescheduleAt: number
}

export interface WorkspaceCheckRouteJson {
  kind: string
  id: string
  operation: string
  source: boolean
  status: number
  body: string
  allow: string
  code: string
}


export interface WorkspaceCheckExecutionJson {
  schemaVersion: 1
  requestID: string
  status: "queued" | "claimed" | "completed"
  queuedAt: number
  target: { channel: string; replyTs?: string } | null
  attempt: { attemptID: string; collectorID: string; claimRequestID: string; claimedAt: number } | null
  receipt: unknown
  notification: { status: "not_requested" | "pending" | "delivered"; attempts: number; nextAttemptAt: number }
  logs: { key: string; sha256: string } | null
  completedAt: number | null
  completionSHA256: string | null
  cleanupReconciledAt: number | null
  machineIdentitySHA256?: string | null
  machinePlatform?: "linux/amd64" | "linux/arm64" | null
}

export const workspaceCheckDispatcherBackend = {
  workspaceCheckDispatcherCheckNotification(input: unknown): string {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_check_notification(p, l, o, ol))
  },
  workspaceCheckDispatcherMachineUsagePinMatches(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_dispatcher_machine_usage_pin_matches)
  },
  workspaceCheckDispatcherReceiptUsageSample(input: unknown): WorkspaceCheckReceiptUsageSampleJson | null {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_receipt_usage_sample(p, l, o, ol))
  },
  workspaceCheckDispatcherUnresolved(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_dispatcher_unresolved)
  },
  workspaceCheckDispatcherMatchesExportedRequest(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_dispatcher_matches_exported_request)
  },
  workspaceCheckDispatcherVerifyPriorExecution(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_verify_prior_execution(p, l, o, ol))
  },
  workspaceCheckDispatcherReceiptMatchesIntent(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_dispatcher_receipt_matches_intent)
  },
  workspaceCheckDispatcherReceiptWithinAttempt(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_dispatcher_receipt_within_attempt)
  },
  workspaceCheckDispatcherReceiptOutcomeAllowed(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_dispatcher_receipt_outcome_allowed)
  },
  workspaceCheckDispatcherCompletionReceiptMatches(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_dispatcher_completion_receipt_matches)
  },
  workspaceCheckDispatcherRequestId(input: unknown): string {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_request_id(p, l, o, ol))
  },
  workspaceCheckDispatcherReconcileBodyValid(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_dispatcher_reconcile_body_valid)
  },
  workspaceCheckDispatcherHasUnresolved(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_dispatcher_has_unresolved)
  },
  workspaceCheckDispatcherStatusText(input: unknown): string {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_status_text(p, l, o, ol))
  },
  workspaceCheckDispatcherPendingIndices(input: unknown): { indices: number[] } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_pending_indices(p, l, o, ol))
  },
  workspaceCheckDispatcherPendingItem(input: unknown): WorkspaceCheckPendingItemJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_pending_item(p, l, o, ol))
  },
  workspaceCheckDispatcherExportedGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_exported_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherTurnBindingPlan(input: unknown): WorkspaceCheckBindingPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_turn_binding_plan(p, l, o, ol))
  },
  workspaceCheckDispatcherTurnAllowedGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_turn_allowed_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherClaimIntentGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_claim_intent_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherExportedIntentGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_exported_intent_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherSourcePresentGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_source_present_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherClaimRecoverable(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_dispatcher_claim_recoverable)
  },
  workspaceCheckDispatcherQueueEventGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_queue_event_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherQueueReply(input: unknown): string {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_queue_reply(p, l, o, ol))
  },
  workspaceCheckDispatcherQueueSourcePlan(input: unknown): WorkspaceCheckQueueSourcePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_queue_source_plan(p, l, o, ol))
  },
  workspaceCheckDispatcherExportResultGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_export_result_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherCollectorGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_collector_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherCollectorImageGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_collector_image_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherAttemptUnresolvedGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_attempt_unresolved_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherClaimPriorIndex(input: unknown): { index: number } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_claim_prior_index(p, l, o, ol))
  },
  workspaceCheckDispatcherQueuedOrder(input: unknown): { requestIDs: string[] } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_queued_order(p, l, o, ol))
  },
  workspaceCheckDispatcherCandidateMatches(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_dispatcher_candidate_matches)
  },
  workspaceCheckDispatcherAttemptFind(input: unknown): WorkspaceCheckAttemptFindJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_attempt_find(p, l, o, ol))
  },
  workspaceCheckDispatcherAttemptCollectorGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_attempt_collector_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherClaimedRow(input: unknown): WorkspaceCheckExecutionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_claimed_row(p, l, o, ol))
  },
  workspaceCheckDispatcherCompletionAttemptGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_completion_attempt_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherCompletionState(input: unknown): WorkspaceCheckCompletionStateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_completion_state(p, l, o, ol))
  },
  workspaceCheckDispatcherReceiptGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_receipt_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherMachineEvidenceGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_machine_evidence_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherLogLengthGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_log_length_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherLogDigestGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_log_digest_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherLogKey(input: unknown): string {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_log_key(p, l, o, ol))
  },
  workspaceCheckDispatcherExistingLogGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_existing_log_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherExistingLogDigestGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_existing_log_digest_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherEncryptionGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_encryption_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherCompletedRow(input: unknown): WorkspaceCheckExecutionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_completed_row(p, l, o, ol))
  },
  workspaceCheckDispatcherReconciledRow(input: unknown): WorkspaceCheckExecutionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_reconciled_row(p, l, o, ol))
  },
  workspaceCheckDispatcherNotifyNextAttempt(input: unknown): WorkspaceCheckNotifyAttemptJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_notify_next_attempt(p, l, o, ol))
  },
  workspaceCheckDispatcherNotifyRowGate(input: unknown): WorkspaceCheckNotifyRowJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_notify_row_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherNotifyLater(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_dispatcher_notify_later)
  },
  workspaceCheckDispatcherNotifyMessage(input: unknown): WorkspaceCheckNotifyMessageJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_notify_message(p, l, o, ol))
  },
  workspaceCheckDispatcherNotifyDeliveryPlan(input: unknown): WorkspaceCheckNotifyDeliveryJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_notify_delivery_plan(p, l, o, ol))
  },
  workspaceCheckDispatcherNotifyResult(input: unknown): WorkspaceCheckNotifyResultJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_notify_result(p, l, o, ol))
  },
  workspaceCheckDispatcherRoute(input: unknown): WorkspaceCheckRouteJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_route(p, l, o, ol))
  },
  workspaceCheckDispatcherRouteNotFoundReply(): WorkspaceCheckReplyJson {
    const raw = callOut((out, outLength) => wasm.workspace_check_dispatcher_route_not_found_reply(out, outLength))
    return JSON.parse(raw) as WorkspaceCheckReplyJson
  },
  workspaceCheckDispatcherCollectorError(input: unknown): WorkspaceCheckReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_collector_error(p, l, o, ol))
  },
  workspaceCheckDispatcherCompletedStatus(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_dispatcher_completed_status)
  },
  workspaceCheckDispatcherMachinePinned(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_dispatcher_machine_pinned)
  },
  workspaceCheckDispatcherReconcileAttemptGate(input: unknown): WorkspaceCheckGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_reconcile_attempt_gate(p, l, o, ol))
  },
  workspaceCheckDispatcherReconcileStatePlan(input: unknown): WorkspaceCheckReconcileStatePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_dispatcher_reconcile_state_plan(p, l, o, ol))
  },
}
