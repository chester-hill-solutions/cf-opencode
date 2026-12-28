/** Wasm export signatures for conversation lifecycle telemetry decisions. */
export interface ConversationTelemetryWasmExports {
  worker_trace_sentinel(out: number, outLength: number): number
  conversation_telemetry_plan(input: number, length: number, out: number, outLength: number): number
  conversation_telemetry_trace_id(input: number, length: number, out: number, outLength: number): number
}
