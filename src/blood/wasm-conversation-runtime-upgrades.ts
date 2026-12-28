/** Wasm export signatures for conversation runtime-upgrade decisions. */
export interface ConversationRuntimeUpgradesWasmExports {
  conversation_runtime_upgrade_pending_lookup(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_has_pending(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_live_gate(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_preview_pending(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_resume_blocked(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_plan_blockers(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_local_snapshot_payload(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_plan_core_payload(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_plan(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_proof_check(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_runtime_availability(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_quiescence_proof_gate(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_after_checkpoint_gate(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_preview_draft_response(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_preview_error_response(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_error_response(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_apply_plan_decision(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_apply_replay(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_apply_pending_decision(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_apply_container_gate(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_apply_receipt(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_apply_error_response(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_checkpoint_gate(input: number, length: number, out: number, outLength: number): number
  conversation_runtime_upgrade_quiescence_failure(input: number, length: number, out: number, outLength: number): number
}
