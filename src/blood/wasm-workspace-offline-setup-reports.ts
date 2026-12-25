/** Wasm export signatures for offline setup report intake decisions. */
export interface WorkspaceOfflineSetupReportsWasmExports {
  workspace_offline_setup_reports_request_plan(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_reports_error_plan(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_reports_same_pin(input: number, length: number): number
  workspace_offline_setup_reports_valid_time(input: number, length: number): number
  workspace_offline_setup_reports_matches_config(input: number, length: number): number
  workspace_offline_setup_reports_matches_intent(input: number, length: number): number
  workspace_offline_setup_reports_config_gate(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_reports_intent_gate(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_reports_verified_source(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_reports_success_plan(input: number, length: number, out: number, outLength: number): number
}
