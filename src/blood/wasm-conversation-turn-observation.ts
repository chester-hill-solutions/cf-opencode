/** Wasm export signatures for conversation turn-observation decisions. */
export interface ConversationTurnObservationWasmExports {
  conversation_turn_observation_active_turn(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_fresh_activity(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_expects_outcome(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_payload_fences(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_payload_stale(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_should_skip(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_busy_plan(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_resume_dispatched(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_stale_plan(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_settlement_plan(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_timeout_plan(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_timeout_log(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_settled_outcome(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_pending_retry_plan(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_poll_plan(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_pump_branch(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_run_error(input: number, length: number, out: number, outLength: number): number
  conversation_turn_observation_stop(input: number, length: number, out: number, outLength: number): number
}
