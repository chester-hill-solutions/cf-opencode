/** Wasm export signatures for workspace GitHub CI evidence decisions. */
export interface WorkspaceGitHubCIWasmExports {
  workspace_github_ci_history(input: number, length: number, out: number, outLength: number): number
  workspace_github_ci_review(input: number, length: number, out: number, outLength: number): number
  workspace_github_ci_latest_run(input: number, length: number, out: number, outLength: number): number
  workspace_github_ci_updated_history(input: number, length: number, out: number, outLength: number): number
  workspace_github_ci_refresh_plan(input: number, length: number, out: number, outLength: number): number
  workspace_github_ci_error_plan(input: number, length: number, out: number, outLength: number): number
  workspace_github_ci_commit_plan(input: number, length: number, out: number, outLength: number): number
}
