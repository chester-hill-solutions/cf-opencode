/** Wasm export signatures for conversation Internet start/change decisions. */
export interface ConversationInternetWasmExports {
  conversation_internet_constants(input: number, length: number, out: number, outLength: number): number
  conversation_internet_key_plan(input: number, length: number, out: number, outLength: number): number
  conversation_internet_browser_plan(input: number, length: number, out: number, outLength: number): number
  conversation_internet_support_gate(input: number, length: number, out: number, outLength: number): number
  conversation_internet_startup_plan(input: number, length: number, out: number, outLength: number): number
  conversation_internet_filter_plan(input: number, length: number, out: number, outLength: number): number
  conversation_internet_broker_gate(input: number, length: number, out: number, outLength: number): number
  conversation_internet_broker_verify_gate(input: number, length: number, out: number, outLength: number): number
  conversation_internet_running_gate(input: number, length: number, out: number, outLength: number): number
  conversation_internet_running_verify(input: number, length: number, out: number, outLength: number): number
  conversation_internet_label_mismatch(input: number, length: number, out: number, outLength: number): number
}
