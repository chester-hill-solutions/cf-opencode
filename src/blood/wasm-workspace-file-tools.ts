/** Wasm export signatures for workspace-file-tool decisions. */
export interface WorkspaceFileToolsWasmExports {
  workspace_peer_plan(input: number, length: number, out: number, outLength: number): number
  workspace_file_tool_names(out: number, outLength: number): number
  workspace_file_plugin_gate(input: number, length: number, out: number, outLength: number): number
  workspace_file_granted_paths(input: number, length: number, out: number, outLength: number): number
  workspace_file_bounded_id(input: number, length: number, out: number, outLength: number): number
  workspace_file_checked_revision(input: number, length: number, out: number, outLength: number): number
  workspace_file_read_input(input: number, inputLength: number, paths: number, pathsLength: number, out: number, outLength: number): number
  workspace_file_read_result(input: number, length: number, out: number, outLength: number): number
  workspace_file_head_input(input: number, length: number, out: number, outLength: number): number
  workspace_file_head_result(input: number, length: number, out: number, outLength: number): number
  workspace_file_edit_input(input: number, inputLength: number, paths: number, pathsLength: number, out: number, outLength: number): number
  workspace_file_canonical_edit_input(input: number, length: number, out: number, outLength: number): number
  workspace_file_edit_request(input: number, length: number, out: number, outLength: number): number
  workspace_file_proposed_intent(input: number, length: number, out: number, outLength: number): number
  workspace_file_claim_plan(input: number, length: number, out: number, outLength: number): number
  workspace_file_save_plan(input: number, length: number, out: number, outLength: number): number
  workspace_file_edit_handle_key(input: number, length: number, out: number, outLength: number): number
  workspace_file_tool_ledger_material(input: number, length: number, out: number, outLength: number): number
  workspace_file_same_intent(input: number, length: number): number
  workspace_file_validate_result(input: number, length: number, out: number, outLength: number): number
  workspace_file_edit_response(input: number, length: number, out: number, outLength: number): number
  workspace_file_inspect_plan(input: number, length: number, out: number, outLength: number): number
  workspace_file_inspect_result(input: number, length: number, out: number, outLength: number): number
  workspace_file_unknown_result(input: number, length: number, out: number, outLength: number): number
  workspace_file_result_terminal(input: number, length: number): number
  workspace_file_observe_input(input: number, length: number, out: number, outLength: number): number
  workspace_file_receipt_key(input: number, length: number, out: number, outLength: number): number
  workspace_file_receipt_intent(input: number, length: number, out: number, outLength: number): number
  workspace_file_post_failure(input: number, length: number, out: number, outLength: number): number
  workspace_file_observed_response(input: number, length: number, out: number, outLength: number): number
  workspace_file_registration_plan(input: number, length: number, out: number, outLength: number): number
  dispatched_workspace_operation(input: number, length: number, out: number, outLength: number): number
}
