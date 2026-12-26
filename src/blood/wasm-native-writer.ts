export interface NativeWriterWasmExports {
  turn_native_writer_gate(input: number, length: number, mask: number, out: number, outLength: number): number
  turn_native_writer_enqueue(enqueued: number, claimed: number): number
  turn_native_writer_revoke(claimed: number, authorized: number): number
  turn_native_writer_cancel(preparing: number, authorized: number, decided: number): number
  turn_native_writer_uncertain(claimed: number, handoff: number, legacy: number, stopped: number, settling: number): number
  turn_native_writer_accepted(decided: number, publish: number, accepted: number): number
  turn_native_writer_denied(denied: number, conflict: number): number
  turn_native_writer_pending(queued: number, running: number): number
  turn_native_writer_call_valid(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_request_id_valid(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_reduce_handoff(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_claim_decision(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_handoff_ready(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_cancellation_fenced(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_pinned_unresolved(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_stopped_decision(input: number, length: number, out: number, outLength: number): number
  turn_native_writer_observed(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_config_valid(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_valid_nonce(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_same_claim(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_pinned_machine(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_reservation(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_parse_owner(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_matches_unverified_claim(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_complete(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_unresolved(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_matches_machine_receipt(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_can_settle(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_can_cancel_prepared(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_cancellation_claim(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_cancelled_post(input: number, length: number, out: number, outLength: number): number
  native_writer_proof_parse_ref(input: number, length: number, out: number, outLength: number): number
  stow_native_writer_plan(input: number, length: number, out: number, outLength: number): number
  native_writer_proof_store(input: number, length: number, out: number, outLength: number): number
}
