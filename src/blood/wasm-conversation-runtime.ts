/** Wasm export signatures for conversation runtime decisions. */
export interface ConversationRuntimeWasmExports {
  conversation_runtime_constants(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_confirmed_stopped(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_inactivity_plan(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_state_plan(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_record_proof(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_mark_verified(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_stop_decision(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_stop_success_plan(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_stop_failure_plan(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_start_plan(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_start_success_plan(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_start_failure_plan(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_port_mode(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_port_plan(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_network_plan(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_authorization_header(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_warm_token_gate(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_warm_container_gate(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_raw_port_entry(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_ready_plan(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_snapshot_fallback_plan(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_not_ready_error(input: number, length: number, out: number, outLength: number): number
}
