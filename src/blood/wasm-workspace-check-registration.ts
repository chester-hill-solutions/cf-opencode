/** Wasm export signatures for workspace-check registration decisions. */
export interface WorkspaceCheckRegistrationWasmExports {
  workspace_check_registration_github_ci_settings(input: number, length: number, out: number, outLength: number): number
  workspace_check_registration_offline_pin(input: number, length: number, out: number, outLength: number): number
  workspace_check_registration_register_plan(input: number, length: number, out: number, outLength: number): number
  workspace_check_registration_notify_plan(input: number, length: number, out: number, outLength: number): number
  workspace_check_registration_notify_result(input: number, length: number, out: number, outLength: number): number
}