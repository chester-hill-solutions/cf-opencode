/** Wasm export signatures for archive-key ring decisions. */
export interface ArchiveKeysWasmExports {
  archive_frame_errors(out: number, length: number): number
  archive_frame_step(stage: number, size: number, required: number): number
  archive_encrypted_length(plaintext: number, chunkSize: number): number
  archive_configured_masters(input: number, length: number, out: number, outLength: number): number
  archive_key_ring_plan(input: number, length: number, out: number, outLength: number): number
  archive_select_key(input: number, length: number, out: number, outLength: number): number
}
