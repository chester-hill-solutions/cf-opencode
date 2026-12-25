/** Wasm export signatures for workspace-check stream framing decisions. */
export interface WorkspaceCheckStreamWasmExports {
  workspace_check_stream_constants(input: number, length: number, out: number, outLength: number): number
  workspace_check_stream_plan(input: number, length: number, out: number, outLength: number): number
  workspace_check_stream_start(input: number, length: number, out: number, outLength: number): number
  workspace_check_stream_add_line(line: number, lineLength: number, previous: number, previousLength: number, flags: number, commitLength: number, out: number, outLength: number): number
  workspace_check_stream_chunk(input: number, length: number, out: number, outLength: number): number
  workspace_check_stream_line(input: number, length: number, out: number, outLength: number): number
  workspace_check_stream_flush(input: number, length: number, out: number, outLength: number): number
  workspace_check_stream_finish_gate(input: number, length: number, out: number, outLength: number): number
}
