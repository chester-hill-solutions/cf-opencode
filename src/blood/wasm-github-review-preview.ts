/** Wasm export signatures for GitHub review preview decisions. */
export interface GitHubReviewPreviewWasmExports {
  github_review_preview_constants(input: number, length: number, out: number, outLength: number): number
  github_review_preview_method_gate(input: number, length: number, out: number, outLength: number): number
  github_review_preview_input_plan(input: number, length: number, out: number, outLength: number): number
  github_review_preview_binding_plan(input: number, length: number, out: number, outLength: number): number
  github_review_preview_result_plan(input: number, length: number, out: number, outLength: number): number
  github_review_preview_source_error_reply(input: number, length: number, out: number, outLength: number): number
}
