/** Wasm export signatures for work-run transfer route decisions. */
export interface WorkRunTransferRouteWasmExports {
  work_run_transfer_body(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_route_plan(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_auth_gate(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_recipient_plan(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_claim_request_gate(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_request_gate(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_source_status(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_source_verify(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_snapshot_verify(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_unavailable_reply(out: number, outLength: number): number
  work_run_transfer_disabled_reply(out: number, outLength: number): number
  work_run_transfer_preview_reply(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_create_source_gate(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_offer_receipt(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_same_offer(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_offer_replay(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_offer_insert_reply(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_offer_reply(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_owned(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_result_gate(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_result_reply(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_list_reply(input: number, length: number, out: number, outLength: number): number
}
