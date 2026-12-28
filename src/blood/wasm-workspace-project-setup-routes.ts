/** Wasm export signatures for workspace project setup route decisions. */
export interface WorkspaceProjectSetupRoutesWasmExports {
  workspace_collector_invalid_char(code: number): number
  workspace_setup_policy(input: number, length: number): number
  workspace_setup_platform(input: number, length: number): number
  workspace_project_setup_routes_method(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_routes_config_gate(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_routes_still_approved(input: number, length: number): number
  workspace_project_setup_routes_intent_input(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_routes_report_gate(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_routes_intent_gate(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_routes_time_gate(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_routes_create_error_plan(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_routes_retain_error_plan(input: number, length: number, out: number, outLength: number): number
}
