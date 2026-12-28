/** Wasm export signatures for workspace preflight route decisions. */
export interface WorkspacePreflightRouteWasmExports {
  workspace_preflight_route(input: number, length: number, out: number, outLength: number): number
  workspace_preflight_gate(input: number, length: number, out: number, outLength: number): number
  workspace_preflight_control_plan(out: number, outLength: number): number
  workspace_preflight_response_gate(input: number, length: number, out: number, outLength: number): number
  workspace_preflight_response_classify(input: number, length: number, out: number, outLength: number): number
  workspace_preflight_response_plan(input: number, length: number, out: number, outLength: number): number
  workspace_preflight_failure(input: number, length: number, out: number, outLength: number): number
}
