/** Wasm export signatures for GitHub review webhook decisions. */
export interface GitHubReviewWebhookWasmExports {
  github_review_webhook_constants(input: number, length: number, out: number, outLength: number): number
  github_review_webhook_path(input: number, length: number, out: number, outLength: number): number
  github_review_webhook_secret_plan(input: number, length: number, out: number, outLength: number): number
  github_review_webhook_route(input: number, length: number, out: number, outLength: number): number
  github_review_webhook_signature_valid(input: number, length: number, out: number, outLength: number): number
  github_review_webhook_content_type_valid(input: number, length: number, out: number, outLength: number): number
  github_review_webhook_request_plan(input: number, length: number, out: number, outLength: number): number
  github_review_webhook_delivery_plan(input: number, length: number, out: number, outLength: number): number
  github_review_webhook_forward_status(input: number, length: number, out: number, outLength: number): number
}