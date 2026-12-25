/** Wasm export signatures for GitHub review automation decisions. */
export interface GitHubReviewAutomationWasmExports {
  github_review_automation_constants(input: number, length: number, out: number, outLength: number): number
  github_review_automation_is_read(input: number, length: number, out: number, outLength: number): number
  github_review_automation_is_path(input: number, length: number, out: number, outLength: number): number
  github_review_automation_route(input: number, length: number, out: number, outLength: number): number
  github_review_automation_error_plan(input: number, length: number, out: number, outLength: number): number
  github_review_automation_parse_rule_input(input: number, length: number, out: number, outLength: number): number
  github_review_automation_read_view(input: number, length: number, out: number, outLength: number): number
  github_review_automation_available_credentials(input: number, length: number, out: number, outLength: number): number
  github_review_automation_available_config(input: number, length: number, out: number, outLength: number): number
  github_review_automation_connection_precheck(input: number, length: number, out: number, outLength: number): number
  github_review_automation_connection_gate(input: number, length: number, out: number, outLength: number): number
  github_review_automation_connection_secret_gate(input: number, length: number, out: number, outLength: number): number
  github_review_automation_connection_reply(input: number, length: number, out: number, outLength: number): number
  github_review_automation_revision_matches(input: number, length: number, out: number, outLength: number): number
  github_review_automation_rule_basis(input: number, length: number, out: number, outLength: number): number
  github_review_automation_repository_gate(input: number, length: number, out: number, outLength: number): number
  github_review_automation_build_rule(input: number, length: number, out: number, outLength: number): number
  github_review_automation_save_outcome(input: number, length: number, out: number, outLength: number): number
  github_review_automation_delivery_status(input: number, length: number, out: number, outLength: number): number
}
