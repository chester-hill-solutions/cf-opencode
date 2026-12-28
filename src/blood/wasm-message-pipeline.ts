/** Wasm export signatures for HTTP message-pipeline decisions. */
export interface MessagePipelineWasmExports {
  public_message_layout(out: number, length: number): number
  public_message_grant(browser: number, present: number): number
  public_message_error(key: number, keyLength: number, mode: number, modeLength: number,
    userOK: number, keyOK: number, grant: number, missing: number, nonblank: number,
    replace: number, boolean: number, out: number, length: number): number
  message_identity_plan(input: number, length: number, out: number, outLength: number): number
  message_maintenance_plan(input: number, length: number, out: number, outLength: number): number
  message_delivery_plan(input: number, length: number, out: number, outLength: number): number
  message_delivery_after_plan(input: number, length: number, out: number, outLength: number): number
  message_delivery_response(input: number, length: number, out: number, outLength: number): number
  message_duplicate_response(input: number, length: number, out: number, outLength: number): number
  message_queue_plan(input: number, length: number, out: number, outLength: number): number
  message_queue_result_action(input: number, length: number, out: number, outLength: number): number
  message_enqueue_options(input: number, length: number, out: number, outLength: number): number
  message_turn(input: number, length: number, out: number, outLength: number): number
  message_admit_outcome(input: number, length: number, out: number, outLength: number): number
  message_claim_decision(input: number, length: number, out: number, outLength: number): number
  message_grant_refusal_response(input: number, length: number, out: number, outLength: number): number
  message_replay_gate(input: number, length: number, out: number, outLength: number): number
  message_replay_missing_response(input: number, length: number, out: number, outLength: number): number
  message_session_failure_plan(input: number, length: number, out: number, outLength: number): number
  message_budget_refusal_plan(input: number, length: number, out: number, outLength: number): number
  message_dispatch_failure_plan(input: number, length: number, out: number, outLength: number): number
  message_unknown_dispatch_effects(input: number, length: number, out: number, outLength: number): number
  message_unknown_dispatch_response(input: number, length: number, out: number, outLength: number): number
  message_accepted_response(input: number, length: number, out: number, outLength: number): number
}
