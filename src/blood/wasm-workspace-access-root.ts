/** Wasm export signatures for repo-root workspace-access catalog and status decisions. */
export interface WorkspaceAccessRootWasmExports {
  slack_workspace_retry(input: number, length: number): number
  slack_workspace_context_plan(input: number, length: number, out: number, outLength: number): number
  slack_workspace_context_result(input: number, length: number, out: number, outLength: number): number
  workspace_access_root_constants(input: number, length: number, out: number, outLength: number): number
  workspace_access_root_slack_environment(input: number, length: number, out: number, outLength: number): number
  workspace_access_root_providers(input: number, length: number, out: number, outLength: number): number
  workspace_access_root_connections(input: number, length: number, out: number, outLength: number): number
  workspace_access_root_resolve(input: number, length: number, out: number, outLength: number): number
  workspace_access_root_url_from_slack(input: number, length: number, out: number, outLength: number): number
  workspace_access_root_valid_key(input: number, length: number): number
  workspace_access_root_status_plan(input: number, length: number, out: number, outLength: number): number
  workspace_access_root_status_response(input: number, length: number, out: number, outLength: number): number
  workspace_access_root_status_body(input: number, length: number, out: number, outLength: number): number
}
