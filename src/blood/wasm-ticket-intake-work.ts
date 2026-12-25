/** Wasm export signatures for ticket-intake admission decisions. */
export interface TicketIntakeWorkWasmExports {
  ticket_intake_path(input: number, length: number): number
  ticket_intake_request_plan(input: number, length: number, out: number, outLength: number): number
  ticket_intake_storage_key(input: number, length: number, out: number, outLength: number): number
  ticket_intake_invalid_record_plan(input: number, length: number, out: number, outLength: number): number
  ticket_intake_lookup_plan(input: number, length: number, out: number, outLength: number): number
  ticket_intake_prior_plan(input: number, length: number, out: number, outLength: number): number
  ticket_intake_binding_gate(input: number, length: number, out: number, outLength: number): number
  ticket_intake_enqueue_plan(input: number, length: number, out: number, outLength: number): number
  ticket_intake_receipt_plan(input: number, length: number, out: number, outLength: number): number
}
