export interface SlackWorkspaceReviewWasmExports {
  slack_review_gate(input: number, length: number, available: number, failed: number, out: number, outLength: number): number
  format_slack_workspace_review(input: number, length: number, out: number, outLength: number): number
}
