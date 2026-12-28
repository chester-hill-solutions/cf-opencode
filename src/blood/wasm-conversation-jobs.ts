/** Wasm export signatures for conversation-job schedule/dispatch decisions. */
export interface ConversationJobsWasmExports {
  conversation_jobs_schedule_validate(input: number, length: number, out: number, outLength: number): number
  conversation_jobs_schedule_plan(input: number, length: number, out: number, outLength: number): number
  conversation_jobs_dispatch_plan(input: number, length: number, out: number, outLength: number): number
}