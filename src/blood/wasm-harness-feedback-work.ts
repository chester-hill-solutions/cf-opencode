/** Wasm export signatures for harness feedback work decisions. */
export interface HarnessFeedbackWorkWasmExports {
  harness_feedback_work_path(input: number, length: number): number
  harness_feedback_issue_work_path(input: number, length: number): number
  harness_feedback_issue_work_action(input: number, length: number, out: number, outLength: number): number
  harness_feedback_work_route(input: number, length: number, out: number, outLength: number): number
  harness_feedback_method_gate(input: number, length: number, out: number, outLength: number): number
  harness_feedback_delivery(input: number, length: number, out: number, outLength: number): number
  harness_feedback_receipt_plan(input: number, length: number, out: number, outLength: number): number
  harness_feedback_get_plan(input: number, length: number, out: number, outLength: number): number
  harness_feedback_prior_plan(input: number, length: number, out: number, outLength: number): number
  harness_feedback_verification_required(input: number, length: number): number
  harness_feedback_verification_gate(input: number, length: number, out: number, outLength: number): number
  harness_feedback_workspace_gate(input: number, length: number, out: number, outLength: number): number
  harness_feedback_enqueue_gate(input: number, length: number, out: number, outLength: number): number
  harness_feedback_pending_reuse(input: number, length: number): number
  harness_feedback_pending_new(input: number, length: number, out: number, outLength: number): number
  harness_feedback_defer_response(input: number, length: number, out: number, outLength: number): number
  harness_feedback_verify_entry(input: number, length: number, out: number, outLength: number): number
  harness_feedback_lookup_plan(input: number, length: number, out: number, outLength: number): number
  harness_feedback_admit_retry(input: number, length: number, out: number, outLength: number): number
  harness_feedback_advance_plan(input: number, length: number, out: number, outLength: number): number
}
