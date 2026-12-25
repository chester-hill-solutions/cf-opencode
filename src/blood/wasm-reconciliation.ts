/** Wasm export signatures for operator reconciliation decisions. */
export interface ReconciliationWasmExports {
  reconciliation_static_response(input: number, length: number, out: number, outLength: number): number
  reconciliation_live_gate(input: number, length: number, out: number, outLength: number): number
  reconciliation_build_gate(input: number, length: number, out: number, outLength: number): number
  reconciliation_authority_gate(input: number, length: number, out: number, outLength: number): number
  reconciliation_review_gate(input: number, length: number, out: number, outLength: number): number
  reconciliation_observed_actual(input: number, length: number, out: number, outLength: number): number
  reconciliation_draft_base(input: number, length: number, out: number, outLength: number): number
  reconciliation_draft_body(input: number, length: number, out: number, outLength: number): number
  reconciliation_same_review(input: number, length: number): number
  reconciliation_apply_entry(input: number, length: number, out: number, outLength: number): number
  reconciliation_apply_existing_gate(input: number, length: number, out: number, outLength: number): number
  reconciliation_retirement_gate(input: number, length: number, out: number, outLength: number): number
  reconciliation_apply_ack_plan(input: number, length: number, out: number, outLength: number): number
  reconciliation_clear_plan(input: number, length: number, out: number, outLength: number): number
  reconciliation_clear_reply(input: number, length: number, out: number, outLength: number): number
}
