/** Wasm export signatures for workspace-check collector decisions. */
export interface WorkspaceCheckCollectorWasmExports {
  workspace_check_collector_config(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_offline_config(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_owner_matches(input: number, length: number): number
  workspace_check_collector_parse_owner(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_request_route(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_api_route(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_access_plan(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_offline_plan(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_offline_report_plan(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_catch_reply(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_discovery_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_owner_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_acquire_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_claim_body_plan(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_claim_stored_owner_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_claim_release_action(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_completion_plan(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_release_gate(input: number, length: number, out: number, outLength: number): number
  workspace_check_collector_release_owner_matches(input: number, length: number): number
}
