/** Wasm export signatures for workspace-publish decisions. */
export interface WorkspacePublishWasmExports {
  workspace_publish_request_plan(input: number, length: number, out: number, outLength: number): number
  workspace_publish_error_plan(input: number, length: number, out: number, outLength: number): number
  workspace_publish_status_reply(input: number, length: number, out: number, outLength: number): number
  workspace_publish_publication_reply(input: number, length: number, out: number, outLength: number): number
  workspace_publish_retained_metadata(input: number, length: number): number
  workspace_publish_binding(input: number, length: number, out: number, outLength: number): number
  workspace_publish_same_binding(input: number, length: number): number
  workspace_publish_binding_equal(input: number, length: number): number
  workspace_publish_publication_access(input: number, length: number, out: number, outLength: number): number
  workspace_publish_selection_plan(input: number, length: number, out: number, outLength: number): number
  workspace_publish_review_projection(input: number, length: number, out: number, outLength: number): number
  workspace_publish_evidence_records(input: number, length: number, out: number, outLength: number): number
  workspace_publish_evidence_binding_matches(input: number, length: number): number
  workspace_publish_evidence_summary(input: number, length: number, out: number, outLength: number): number
  workspace_publish_evidence_selection(input: number, length: number, out: number, outLength: number): number
  workspace_publish_evidence_record_match(input: number, length: number): number
  workspace_publish_evidence_check(input: number, length: number, out: number, outLength: number): number
  workspace_publish_compose_evidence(input: number, length: number, out: number, outLength: number): number
  workspace_publish_evidence_attempt(input: number, length: number, out: number, outLength: number): number
  workspace_publish_evidence_delivery(input: number, length: number, out: number, outLength: number): number
  workspace_publish_evidence_save(input: number, length: number, out: number, outLength: number): number
  workspace_publish_publish_plan(input: number, length: number, out: number, outLength: number): number
  workspace_publish_journal_record(input: number, length: number, out: number, outLength: number): number
  workspace_publish_start_plan(input: number, length: number, out: number, outLength: number): number
  workspace_publish_start_remote_plan(input: number, length: number, out: number, outLength: number): number
  workspace_publish_resume_plan(input: number, length: number, out: number, outLength: number): number
  workspace_publish_matches_request(input: number, length: number): number
  workspace_publish_reconcile_plan(input: number, length: number, out: number, outLength: number): number
  workspace_publish_entry_stage(input: number, length: number, out: number, outLength: number): number
  workspace_publish_control_push(input: number, length: number, out: number, outLength: number): number
  workspace_publish_push_result_plan(input: number, length: number, out: number, outLength: number): number
  workspace_publish_confirm_gate(input: number, length: number, out: number, outLength: number): number
  workspace_publish_pull_request(input: number, length: number, out: number, outLength: number): number
  workspace_publish_receipt(input: number, length: number, out: number, outLength: number): number
  workspace_publish_journal_receipt(input: number, length: number, out: number, outLength: number): number
}
