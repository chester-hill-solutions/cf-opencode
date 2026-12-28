/** Wasm export signatures for GitHub review report policy and reply validation. */
export interface GitHubReviewReportWasmExports {
  github_review_report_constants(input: number, length: number, out: number, outLength: number): number
  github_review_report_valid_brief(input: number, length: number, out: number, outLength: number): number
  github_review_report_precheck(input: number, length: number, out: number, outLength: number): number
  github_review_report_reviewer_requested(input: number, length: number, out: number, outLength: number): number
  github_review_report_source_plan(input: number, length: number, out: number, outLength: number): number
  github_review_report_recheck_plan(input: number, length: number, out: number, outLength: number): number
  github_review_report_admission_gate(input: number, length: number, out: number, outLength: number): number
  github_review_report_request_plan(input: number, length: number, out: number, outLength: number): number
  github_review_report_failure_plan(input: number, length: number, out: number, outLength: number): number
  github_review_report_parse(input: number, length: number, out: number, outLength: number): number
}
