/** Wasm export signatures for provider credential repair decisions. */
export interface ProviderRepairWasmExports {
  provider_repair_constants(input: number, length: number, out: number, outLength: number): number
  provider_repair_stable(input: number, length: number, out: number, outLength: number): number
  provider_repair_key_credential(input: number, length: number, out: number, outLength: number): number
  provider_repair_parse_request(input: number, length: number, out: number, outLength: number): number
  provider_repair_parse_repair(input: number, length: number, out: number, outLength: number): number
  provider_repair_selected(input: number, length: number, out: number, outLength: number): number
  provider_repair_source(input: number, length: number, out: number, outLength: number): number
  provider_repair_prior_selection(input: number, length: number, out: number, outLength: number): number
  provider_repair_identity(input: number, length: number, out: number, outLength: number): number
  provider_repair_preview_plan(input: number, length: number, out: number, outLength: number): number
  provider_repair_capsule_key(input: number, length: number, out: number, outLength: number): number
  provider_repair_capsule_read_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_eligible(input: number, length: number, out: number, outLength: number): number
  provider_repair_capture_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_checkpoint_verified(input: number, length: number, out: number, outLength: number): number
  provider_repair_history_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_capsule_bundle_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_source_fingerprint_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_destination_fingerprint_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_current_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_activation_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_restored_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_pending_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_warm_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_prepare_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_preview_match_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_pending_limit_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_pending_changed_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_has_pending(input: number, length: number, out: number, outLength: number): number
  provider_repair_verify_row(input: number, length: number, out: number, outLength: number): number
  provider_repair_existing_plan(input: number, length: number, out: number, outLength: number): number
  provider_repair_source_select(input: number, length: number, out: number, outLength: number): number
  provider_repair_get_request_gate(input: number, length: number, out: number, outLength: number): number
  provider_repair_route(input: number, length: number, out: number, outLength: number): number
  provider_repair_new_repair(input: number, length: number, out: number, outLength: number): number
  provider_repair_complete_row(input: number, length: number, out: number, outLength: number): number
  provider_repair_create_request(input: number, length: number, out: number, outLength: number): number
  provider_repair_activate_request(input: number, length: number, out: number, outLength: number): number
  provider_repair_get_reply(input: number, length: number, out: number, outLength: number): number
  provider_repair_preview_reply(input: number, length: number, out: number, outLength: number): number
  provider_repair_result_reply(input: number, length: number, out: number, outLength: number): number
  provider_repair_error_reply(input: number, length: number, out: number, outLength: number): number
  provider_repair_latest_truthy(input: number, length: number): number
}
