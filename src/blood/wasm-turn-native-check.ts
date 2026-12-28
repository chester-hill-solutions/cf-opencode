/** Wasm export signatures for turn-scoped native-check decisions. */
export interface TurnNativeCheckWasmExports {
  turn_native_check_input_gate(input: number, length: number, out: number, outLength: number): number
  turn_native_check_request_id_gate(input: number, length: number, out: number, outLength: number): number
  turn_native_check_active_owner(input: number, length: number, out: number, outLength: number): number
  turn_native_check_owned_gate(input: number, length: number, out: number, outLength: number): number
  turn_native_check_command_gate(input: number, length: number, out: number, outLength: number): number
  turn_native_check_observe_plan(input: number, length: number, out: number, outLength: number): number
  turn_native_check_publication_result(input: number, length: number, out: number, outLength: number): number
  turn_native_check_start_result(input: number, length: number, out: number, outLength: number): number
  turn_native_check_should_wait(input: number, length: number, out: number, outLength: number): number
}
