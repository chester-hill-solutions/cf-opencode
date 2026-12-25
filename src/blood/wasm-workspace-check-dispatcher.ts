/** Wasm export signatures for workspace-check dispatcher decisions. */
export interface WorkspaceCheckDispatcherWasmExports {
  workspace_check_dispatcher_check_notification(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_machine_usage_pin_matches(input: number, length: number): number
  workspace_check_dispatcher_receipt_usage_sample(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_unresolved(input: number, length: number): number
  workspace_check_dispatcher_matches_exported_request(input: number, length: number): number
  workspace_check_dispatcher_verify_prior_execution(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_receipt_matches_intent(input: number, length: number): number
  workspace_check_dispatcher_receipt_within_attempt(input: number, length: number): number
  workspace_check_dispatcher_receipt_outcome_allowed(input: number, length: number): number
  workspace_check_dispatcher_completion_receipt_matches(input: number, length: number): number
  workspace_check_dispatcher_request_id(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_reconcile_body_valid(input: number, length: number): number
  workspace_check_dispatcher_has_unresolved(input: number, length: number): number
  workspace_check_dispatcher_status_text(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_pending_indices(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_pending_item(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_exported_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_turn_binding_plan(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_turn_allowed_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_claim_intent_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_exported_intent_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_source_present_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_claim_recoverable(input: number, length: number): number
  workspace_check_dispatcher_queue_event_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_queue_reply(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_queue_source_plan(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_export_result_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_collector_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_collector_image_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_attempt_unresolved_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_claim_prior_index(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_queued_order(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_candidate_matches(input: number, length: number): number
  workspace_check_dispatcher_attempt_find(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_attempt_collector_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_claimed_row(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_completion_attempt_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_completion_state(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_receipt_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_machine_evidence_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_log_length_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_log_digest_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_log_key(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_existing_log_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_existing_log_digest_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_encryption_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_completed_row(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_reconciled_row(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_notify_next_attempt(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_notify_row_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_notify_later(input: number, length: number): number
  workspace_check_dispatcher_notify_message(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_notify_delivery_plan(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_notify_result(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_route(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_route_not_found_reply(out: number, outLength: number): number
  workspace_check_dispatcher_collector_error(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_completed_status(input: number, length: number): number
  workspace_check_dispatcher_machine_pinned(input: number, length: number): number
  workspace_check_dispatcher_reconcile_attempt_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_dispatcher_reconcile_state_plan(input: number, length: number, out: number, outLength: number): number
}
