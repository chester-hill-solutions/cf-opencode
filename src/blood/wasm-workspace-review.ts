/** Wasm export signatures for workspace-review decisions. */
export interface WorkspaceReviewWasmExports {
  workspace_review_check_path(input: number, length: number): number
  workspace_review_check_route(input: number, length: number, out: number, outLength: number): number
  workspace_review_request_plan(input: number, length: number, out: number, outLength: number): number
  workspace_review_error_plan(input: number, length: number, out: number, outLength: number): number
  workspace_review_refusal_plan(input: number, length: number, out: number, outLength: number): number
  workspace_review_method_plan(input: number, length: number, out: number, outLength: number): number
  workspace_review_public_error(input: number, length: number, out: number, outLength: number): number
  workspace_review_comparison(input: number, length: number, out: number, outLength: number): number
  workspace_review_result(input: number, length: number, out: number, outLength: number): number
  workspace_review_check(input: number, length: number, out: number, outLength: number): number
  workspace_review_repository(input: number, length: number, out: number, outLength: number): number
  workspace_review_revision_selection(input: number, length: number, out: number, outLength: number): number
  workspace_review_summary_selection(input: number, length: number, out: number, outLength: number): number
  workspace_review_selected_binding(input: number, length: number, out: number, outLength: number): number
  workspace_review_binding(input: number, length: number, out: number, outLength: number): number
  workspace_review_slack_plan(input: number, length: number, out: number, outLength: number): number
  workspace_review_binding_equal(input: number, length: number, out: number, outLength: number): number
  workspace_review_binding_matches(input: number, length: number, out: number, outLength: number): number
  workspace_review_raw_matches(input: number, length: number): number
  workspace_review_has_checkpoint(input: number, length: number): number
  workspace_review_filter_intents(input: number, length: number, out: number, outLength: number): number
  workspace_review_setup_reports(input: number, length: number, out: number, outLength: number): number
  workspace_review_github_ci_authority(input: number, length: number): number
  workspace_review_revision_copy(input: number, length: number, out: number, outLength: number): number
  workspace_review_revision_response(input: number, length: number, out: number, outLength: number): number
  workspace_review_revision_error(input: number, length: number, out: number, outLength: number): number
  workspace_review_patch_export_error(input: number, length: number, out: number, outLength: number): number
  workspace_review_summary_order(input: number, length: number, out: number, outLength: number): number
  workspace_review_summary_error(input: number, length: number, out: number, outLength: number): number
  workspace_review_summary_response(input: number, length: number, out: number, outLength: number): number
  workspace_review_restore_binding_id(input: number, length: number, out: number, outLength: number): number
  workspace_review_restore_binding_gate(input: number, length: number, out: number, outLength: number): number
  workspace_review_restore_blocked(input: number, length: number): number
  workspace_review_restore_gate(input: number, length: number, out: number, outLength: number): number
  workspace_review_restore_checkpoint(input: number, length: number, out: number, outLength: number): number
  workspace_review_restore_plan(input: number, length: number, out: number, outLength: number): number
  workspace_review_restore_availability(input: number, length: number, out: number, outLength: number): number
  workspace_review_matches_head(input: number, length: number): number
  workspace_review_slack_error(input: number, length: number, out: number, outLength: number): number
  workspace_review_checks_target(input: number, length: number, out: number, outLength: number): number
  workspace_review_checks_status(input: number, length: number, out: number, outLength: number): number
  workspace_review_checks_status_failure(input: number, length: number, out: number, outLength: number): number
}
