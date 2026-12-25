/** Wasm export signatures for Slack intake decisions. */
export interface SlackIntakeWasmExports {
  slack_intake_constants(out: number, outLength: number): number
  slack_intake_thread_key(input: number, length: number, out: number, outLength: number): number
  slack_intake_stub_name(input: number, length: number, out: number, outLength: number): number
  slack_intake_request_plan(input: number, length: number, out: number, outLength: number): number
  slack_intake_body_plan(input: number, length: number, out: number, outLength: number): number
  slack_intake_accept_plan(input: number, length: number, out: number, outLength: number): number
  slack_intake_accept_store_plan(input: number, length: number, out: number, outLength: number): number
  slack_intake_status_plan(input: number, length: number, out: number, outLength: number): number
  slack_intake_claim_plan(input: number, length: number, out: number, outLength: number): number
  slack_intake_retry_plan(input: number, length: number, out: number, outLength: number): number
  slack_intake_drain_plan(input: number, length: number, out: number, outLength: number): number
  slack_intake_complete_plan(input: number, length: number, out: number, outLength: number): number
  slack_intake_history_prune_plan(input: number, length: number, out: number, outLength: number): number
  slack_intake_alarm_plan(input: number, length: number, out: number, outLength: number): number
  slack_intake_forward_http_plan(input: number, length: number, out: number, outLength: number): number
  slack_intake_forward_ack_plan(input: number, length: number, out: number, outLength: number): number
  slack_intake_forward_body_plan(input: number, length: number, out: number, outLength: number): number
  slack_intake_resolution_gate(input: number, length: number, out: number, outLength: number): number
}
