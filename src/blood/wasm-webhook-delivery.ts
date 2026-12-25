/** Wasm export signatures for conversation webhook-delivery decisions. */
export interface WebhookDeliveryWasmExports {
  webhook_delivery_constants(input: number, length: number, out: number, outLength: number): number
  webhook_is_route(input: number, length: number, out: number, outLength: number): number
  webhook_is_settings(input: number, length: number, out: number, outLength: number): number
  webhook_request_gate(input: number, length: number, out: number, outLength: number): number
  webhook_owner_gate(input: number, length: number, out: number, outLength: number): number
  webhook_ingest_owner_allowed(input: number, length: number, out: number, outLength: number): number
  webhook_scope_gate(input: number, length: number, out: number, outLength: number): number
  webhook_scope_owner_matches(input: number, length: number, out: number, outLength: number): number
  webhook_receive_gate(input: number, length: number, out: number, outLength: number): number
  webhook_rate_plan(input: number, length: number, out: number, outLength: number): number
  webhook_receipt_live(input: number, length: number, out: number, outLength: number): number
  webhook_receipt_key(input: number, length: number, out: number, outLength: number): number
  webhook_expire_range(input: number, length: number, out: number, outLength: number): number
  webhook_expire_keys(input: number, length: number, out: number, outLength: number): number
  webhook_expiry_log_key(input: number, length: number, out: number, outLength: number): number
  webhook_entry_status(input: number, length: number, out: number, outLength: number): number
  webhook_receipt(input: number, length: number, out: number, outLength: number): number
  webhook_ack_plan(input: number, length: number, out: number, outLength: number): number
  webhook_duplicate_plan(input: number, length: number, out: number, outLength: number): number
  webhook_error_plan(input: number, length: number, out: number, outLength: number): number
  webhook_evaluate(input: number, length: number, out: number, outLength: number): number
  webhook_map_hook_data(input: number, length: number, out: number, outLength: number): number
  webhook_task_plan(input: number, length: number, out: number, outLength: number): number
  webhook_blocked_entry(input: number, length: number, out: number, outLength: number): number
}
