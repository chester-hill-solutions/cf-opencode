/** Wasm export signatures for workspace-check source decisions. */
export interface WorkspaceCheckSourceWasmExports {
  workspace_check_source_is_oid(input: number, length: number): number
  workspace_check_source_head_request(input: number, length: number, out: number, outLength: number): number
  workspace_check_source_snapshot_request(input: number, length: number, out: number, outLength: number): number
  workspace_check_source_checked_head(input: number, length: number, out: number, outLength: number): number
}
