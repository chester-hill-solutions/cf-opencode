/** Wasm export signatures for GitHub review-source decisions. */
export interface GitHubReviewSourceWasmExports {
  github_review_source_constants(input: number, length: number, out: number, outLength: number): number
  github_review_source_valid_repository(input: number, length: number): number
  github_review_source_valid_snapshot_input(input: number, length: number): number
  github_review_source_valid_diff_input(input: number, length: number): number
  github_review_source_hunk_range(input: number, length: number, out: number, outLength: number): number
  github_review_source_validate_patch(input: number, length: number): number
  github_review_source_response_gate(input: number, length: number): number
  github_review_source_request_plan(input: number, length: number, out: number, outLength: number): number
  github_review_source_parse_repository(input: number, length: number, out: number, outLength: number): number
  github_review_source_parse_snapshot(input: number, length: number, out: number, outLength: number): number
  github_review_source_parse_comparison(input: number, length: number, out: number, outLength: number): number
}
