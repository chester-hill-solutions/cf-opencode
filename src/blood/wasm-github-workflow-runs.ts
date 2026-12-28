/** Wasm export signatures for GitHub workflow-runs decisions. */
export interface GitHubWorkflowRunsWasmExports {
  github_workflow_runs_constants(input: number, length: number, out: number, outLength: number): number
  github_workflow_runs_request_plan(input: number, length: number, out: number, outLength: number): number
  github_workflow_runs_repository_gate(input: number, length: number): number
  github_workflow_runs_result(input: number, length: number, out: number, outLength: number): number
}
