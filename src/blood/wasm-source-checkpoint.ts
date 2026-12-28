/** Wasm export signatures for source-checkpoint decisions. */
export interface SourceCheckpointWasmExports {
  source_checkpoint_constants(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_is_path(input: number, length: number): number
  source_checkpoint_status(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_public_source(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_matching(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_failure(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_route(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_capture_gate(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_capture_request(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_capture_response(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_base_gate(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_binding_gate(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_binding_bound(input: number, length: number): number
  source_checkpoint_patch_key(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_source_record(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_capture_failure_patch(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_published_patch(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_key_gate(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_object_gate(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_length_gate(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_digest_gate(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_read_failure(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_download_plan(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_download_recheck(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_download_headers(input: number, length: number, out: number, outLength: number): number
  source_checkpoint_download_error(input: number, length: number, out: number, outLength: number): number
}
