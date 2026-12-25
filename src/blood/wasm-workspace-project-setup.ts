/** Wasm export signatures for workspace project setup profile and inputs decisions. */
export interface WorkspaceProjectSetupWasmExports {
  parse_workspace_project_setup_profile(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_inputs(input: number, length: number, out: number, outLength: number): number
}
