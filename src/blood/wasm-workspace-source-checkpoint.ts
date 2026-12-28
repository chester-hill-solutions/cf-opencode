/** Wasm export signatures for source-recovery and checkpoint-display decisions. */
export interface WorkspaceSourceCheckpointWasmExports {
  workspace_source_checkpoint_constants(input: number, length: number, out: number, outLength: number): number
  is_source_restore_failure(input: number, length: number): number
  is_source_checkpoint_error(input: number, length: number): number
  source_checkpoint_error_label(input: number, length: number, out: number, outLength: number): number
  workspace_source_checkpoint_failure_record(input: number, length: number, out: number, outLength: number): number
  parse_source_restore_failure(input: number, length: number, out: number, outLength: number): number
  short_commit(input: number, length: number, out: number, outLength: number): number
  source_restore_failure_detail(input: number, length: number, out: number, outLength: number): number
  source_restore_failure_message(input: number, length: number, out: number, outLength: number): number
  source_restore_failure_display(input: number, length: number, out: number, outLength: number): number
  parse_source_restore(input: number, length: number, out: number, outLength: number): number
  checkpoint_failure_display(input: number, length: number, out: number, outLength: number): number
}
