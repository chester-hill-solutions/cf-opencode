/** Wasm export signatures for workspace repository route decisions. */
export interface WorkspaceRepositoryRouteWasmExports {
  workspace_repository_route(input: number, length: number, out: number, outLength: number): number
  workspace_repository_get_reply(input: number, length: number, out: number, outLength: number): number
  workspace_repository_unavailable_reply(out: number, outLength: number): number
  workspace_repository_invalid_selection_reply(out: number, outLength: number): number
  workspace_repository_put_preflight(input: number, length: number, out: number, outLength: number): number
  workspace_repository_defaults_plan(input: number, length: number, out: number, outLength: number): number
  workspace_repository_selection_plan(input: number, length: number, out: number, outLength: number): number
  workspace_repository_fresh_gate(input: number, length: number, out: number, outLength: number): number
  workspace_repository_storage_metadata_allowed(input: number, length: number): number
  workspace_repository_tombstone_key(input: number, length: number): number
  workspace_repository_storage_needs_snapshot(input: number, length: number, out: number, outLength: number): number
  workspace_repository_has_unrelated_storage(input: number, length: number, out: number, outLength: number): number
  workspace_repository_result_reply(input: number, length: number, out: number, outLength: number): number
}