/** Wasm export signatures for conversation-side lease intent decisions. */
export interface ConversationLeaseWasmExports {
  conversation_lease_constants(input: number, length: number, out: number, outLength: number): number
  conversation_lease_status(input: number, length: number, out: number, outLength: number): number
  conversation_lease_ensure_held(input: number, length: number, out: number, outLength: number): number
  conversation_lease_disabled_release(input: number, length: number, out: number, outLength: number): number
  conversation_lease_current(input: number, length: number, out: number, outLength: number): number
  conversation_lease_expiry(input: number, length: number, out: number, outLength: number): number
  conversation_lease_renew(input: number, length: number, out: number, outLength: number): number
  conversation_lease_maintain(input: number, length: number, out: number, outLength: number): number
  conversation_lease_released_branch(input: number, length: number, out: number, outLength: number): number
  conversation_lease_release_pending(input: number, length: number, out: number, outLength: number): number
  conversation_lease_stop_gate(input: number, length: number, out: number, outLength: number): number
  conversation_lease_stop_decision(input: number, length: number, out: number, outLength: number): number
  conversation_lease_release_unused_gate(input: number, length: number, out: number, outLength: number): number
  conversation_lease_release_start(input: number, length: number, out: number, outLength: number): number
  conversation_lease_release_unchecked(input: number, length: number, out: number, outLength: number): number
  conversation_lease_acknowledges(input: number, length: number, out: number, outLength: number): number
  conversation_lease_acquire_start(input: number, length: number, out: number, outLength: number): number
  conversation_lease_acquire_outcome(input: number, length: number, out: number, outLength: number): number
  conversation_lease_release_outcome(input: number, length: number, out: number, outLength: number): number
}
