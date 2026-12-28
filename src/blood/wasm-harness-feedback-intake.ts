/** Wasm export signatures for harness-feedback intake decisions. */
export interface HarnessFeedbackIntakeWasmExports {
  harness_feedback_intake_constants(input: number, length: number, out: number, outLength: number): number
  harness_feedback_intake_availability_gate(input: number, length: number, out: number, outLength: number): number
  harness_feedback_intake_method_gate(input: number, length: number, out: number, outLength: number): number
  harness_feedback_intake_invalid_report_plan(input: number, length: number, out: number, outLength: number): number
  harness_feedback_intake_storage_key(input: number, length: number, out: number, outLength: number): number
  harness_feedback_intake_prior_claim(input: number, length: number, out: number, outLength: number): number
  harness_feedback_intake_quota_claim(input: number, length: number, out: number, outLength: number): number
  harness_feedback_intake_write_plan(input: number, length: number, out: number, outLength: number): number
}
