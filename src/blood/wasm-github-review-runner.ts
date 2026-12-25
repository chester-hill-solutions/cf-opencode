/** Wasm export signatures for GitHub review runner policy and transition plans. */
export interface GitHubReviewRunnerWasmExports {
  github_review_runner_constants(input: number, length: number, out: number, outLength: number): number
  github_review_runner_wake_after(input: number, length: number, out: number, outLength: number): number
  github_review_runner_process_phase(input: number, length: number, out: number, outLength: number): number
  github_review_runner_reserved_config(input: number, length: number, out: number, outLength: number): number
  github_review_runner_config_gate(input: number, length: number, out: number, outLength: number): number
  github_review_runner_rule_current(input: number, length: number, out: number, outLength: number): number
  github_review_runner_scope_current(input: number, length: number, out: number, outLength: number): number
  github_review_runner_admit_plan(input: number, length: number, out: number, outLength: number): number
  github_review_runner_admission_gate(input: number, length: number, out: number, outLength: number): number
  github_review_runner_reserve_plan(input: number, length: number, out: number, outLength: number): number
  github_review_runner_mark_receipt_plan(input: number, length: number, out: number, outLength: number): number
  github_review_runner_dispatch_update_plan(input: number, length: number, out: number, outLength: number): number
  github_review_runner_finish_plan(input: number, length: number, out: number, outLength: number): number
  github_review_runner_settle_plan(input: number, length: number, out: number, outLength: number): number
  github_review_runner_settlement_plan(input: number, length: number, out: number, outLength: number): number
  github_review_runner_recovery_plan(input: number, length: number, out: number, outLength: number): number
}
