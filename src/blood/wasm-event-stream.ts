/** Wasm export signatures for conversation event-stream decisions. */
export interface EventStreamWasmExports {
  event_stream_constants(out: number, outLength: number): number
  event_stream_last_event_id(input: number, length: number): number
  event_stream_open_plan(input: number, length: number, out: number, outLength: number): number
  event_stream_response_plan(out: number, outLength: number): number
  event_stream_enqueue_plan(input: number, length: number, out: number, outLength: number): number
  event_stream_post_enqueue_plan(input: number, length: number, out: number, outLength: number): number
  event_stream_drop_plan(input: number, length: number, out: number, outLength: number): number
  event_stream_heartbeat_plan(input: number, length: number, out: number, outLength: number): number
  event_stream_job_plan(input: number, length: number, out: number, outLength: number): number
  event_stream_reschedule_plan(input: number, length: number, out: number, outLength: number): number
}
