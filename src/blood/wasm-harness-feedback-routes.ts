export interface HarnessFeedbackRoutesWasmExports {
  feedback_method_status(pointer: number, length: number): number
  feedback_webhook_path(pointer: number, length: number): number
  feedback_webhook_ready(length: number, configured: number): number
  feedback_auth_status(valid: number): number
  feedback_media_status(pointer: number, length: number): number
  feedback_route_policy(out: number, capacity: number): number
  feedback_event_status(pointer: number, length: number): number
  feedback_target(repository: number, issue: number, out: number, capacity: number): number
  feedback_needs_lookup(status: number): number
  feedback_queue_plan(pointer: number, length: number, out: number, capacity: number): number
  feedback_selection_status(ok: number, status: number): number
  feedback_register(status: number): number
}
