/** Wasm export signatures for workspace-access decisions. */
export interface WorkspaceAccessWasmExports {
  workspace_access_constants(input: number, length: number, out: number, outLength: number): number
  workspace_access_route(input: number, length: number, out: number, outLength: number): number
  workspace_access_tool_method(input: number, length: number, out: number, outLength: number): number
  workspace_access_tool_auth(input: number, length: number, out: number, outLength: number): number
  workspace_access_issue_input(input: number, length: number, out: number, outLength: number): number
  workspace_access_submit_input(input: number, length: number, out: number, outLength: number): number
  workspace_access_tool_input(input: number, length: number, out: number, outLength: number): number
  workspace_access_scope(input: number, length: number, out: number, outLength: number): number
  workspace_access_tool_scope(input: number, length: number, out: number, outLength: number): number
  workspace_access_has_live_link(input: number, length: number): number
  workspace_access_active_request(input: number, length: number): number
  workspace_access_catalog_reply(input: number, length: number, out: number, outLength: number): number
  workspace_access_error_reply(input: number, length: number, out: number, outLength: number): number
  workspace_access_lookup_result(input: number, length: number, out: number, outLength: number): number
  workspace_access_saved_status_action(input: number, length: number, out: number, outLength: number): number
  workspace_access_workspace_source(input: number, length: number, out: number, outLength: number): number
  workspace_access_request_access_plan(input: number, length: number, out: number, outLength: number): number
  workspace_access_credential_input(input: number, length: number, out: number, outLength: number): number
  workspace_access_connections_equal(input: number, length: number): number
  workspace_access_stage_record(input: number, length: number, out: number, outLength: number): number
  workspace_access_stage_prior_matches(input: number, length: number): number
  workspace_access_prompt_claim(input: number, length: number, out: number, outLength: number): number
  workspace_access_prompt_message(input: number, length: number, out: number, outLength: number): number
  workspace_access_prompt_posted(input: number, length: number, out: number, outLength: number): number
  workspace_access_intake_route(input: number, length: number, out: number, outLength: number): number
  workspace_access_issue_link_gate(input: number, length: number, out: number, outLength: number): number
  workspace_access_issue_link_result(input: number, length: number, out: number, outLength: number): number
  workspace_access_submit_gate(input: number, length: number, out: number, outLength: number): number
  workspace_access_submit_result(input: number, length: number, out: number, outLength: number): number
  workspace_access_accept_gate(input: number, length: number): number
  workspace_access_verified_record(input: number, length: number, out: number, outLength: number): number
  workspace_access_finish_remember_gate(input: number, length: number, out: number, outLength: number): number
  workspace_access_migrate_verified(input: number, length: number): number
  workspace_access_migrate_remembered(input: number, length: number): number
  workspace_access_remember_reply(input: number, length: number, out: number, outLength: number): number
  workspace_access_observe_entry(input: number, length: number): number
  workspace_access_observe_start(input: number, length: number, out: number, outLength: number): number
  workspace_access_observe_plan(input: number, length: number, out: number, outLength: number): number
  workspace_access_continue_gate(input: number, length: number, out: number, outLength: number): number
  workspace_access_expire_decision(input: number, length: number, out: number, outLength: number): number
  workspace_access_resume_needs_patch(input: number, length: number): number
  workspace_access_resume_patch(input: number, length: number, out: number, outLength: number): number
  workspace_access_verified_prompt(input: number, length: number, out: number, outLength: number): number
  workspace_access_unavailable_verified_text(input: number, length: number, out: number, outLength: number): number
  workspace_access_resume_status_text(input: number, length: number, out: number, outLength: number): number
  workspace_access_resume_remember_gate(input: number, length: number, out: number, outLength: number): number
  workspace_access_can_resume(input: number, length: number): number
  workspace_access_synthetic_payload(input: number, length: number, out: number, outLength: number): number
}
