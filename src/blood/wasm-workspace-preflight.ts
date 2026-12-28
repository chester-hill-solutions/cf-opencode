/** Wasm export signatures for workspace-preflight validation and projection. */
export interface WorkspacePreflightWasmExports {
  workspace_preflight_parse(input: number, length: number, out: number, outLength: number): number
}
