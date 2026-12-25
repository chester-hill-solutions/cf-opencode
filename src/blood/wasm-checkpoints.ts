/** Wasm export signatures for checkpoint archive policy decisions. */
export interface CheckpointsWasmExports {
  checkpoints_constants(input: number, length: number, out: number, outLength: number): number
  checkpoints_prefix(input: number, length: number, out: number, outLength: number): number
  checkpoints_archive_keys(input: number, length: number, out: number, outLength: number): number
  checkpoints_archive_plan(input: number, length: number, out: number, outLength: number): number
  checkpoints_source_quiescent(input: number, length: number): number
  checkpoints_crypto_key_gate(input: number, length: number, out: number, outLength: number): number
  checkpoints_latest_mode(input: number, length: number, out: number, outLength: number): number
  checkpoints_latest_missing(input: number, length: number, out: number, outLength: number): number
  checkpoints_latest_recorded(input: number, length: number, out: number, outLength: number): number
  checkpoints_legacy_selection(input: number, length: number, out: number, outLength: number): number
  checkpoints_split_verify_start(input: number, length: number, out: number, outLength: number): number
  checkpoints_split_object(input: number, length: number, out: number, outLength: number): number
  checkpoints_split_chunk(input: number, length: number, out: number, outLength: number): number
  checkpoints_split_end(input: number, length: number, out: number, outLength: number): number
  checkpoints_prune_plan(input: number, length: number, out: number, outLength: number): number
  checkpoints_upload_gate(input: number, length: number, out: number, outLength: number): number
  checkpoints_archive_metadata(input: number, length: number, out: number, outLength: number): number
  checkpoints_upload_head(input: number, length: number, out: number, outLength: number): number
  checkpoints_require_part_lookup(input: number, length: number, out: number, outLength: number): number
  checkpoints_require_part_miss(input: number, length: number, out: number, outLength: number): number
  checkpoints_legacy_response(input: number, length: number, out: number, outLength: number): number
  checkpoints_legacy_patch(input: number, length: number, out: number, outLength: number): number
  checkpoints_state_part(input: number, length: number, out: number, outLength: number): number
  checkpoints_workspace_part(input: number, length: number, out: number, outLength: number): number
  checkpoints_archive_mode(input: number, length: number, out: number, outLength: number): number
  checkpoints_archive_skipped(input: number, length: number): number
  checkpoints_publish_split(input: number, length: number, out: number, outLength: number): number
  checkpoints_retry_gate(input: number, length: number, out: number, outLength: number): number
  checkpoints_retry_abandon(input: number, length: number, out: number, outLength: number): number
  checkpoints_retry_result(input: number, length: number, out: number, outLength: number): number
  checkpoints_capture_success_plan(input: number, length: number, out: number, outLength: number): number
  checkpoints_capture_success_telemetry(input: number, length: number, out: number, outLength: number): number
  checkpoints_capture_failure_intro(input: number, length: number, out: number, outLength: number): number
  checkpoints_capture_failure_telemetry(input: number, length: number, out: number, outLength: number): number
  checkpoints_retry_timing(input: number, length: number, out: number, outLength: number): number
  checkpoints_capture_failure_patch(input: number, length: number, out: number, outLength: number): number
  checkpoints_decrypt_gate(input: number, length: number): number
}
