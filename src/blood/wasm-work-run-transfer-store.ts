/** Wasm export signatures for work-run transfer store decisions. */
export interface WorkRunTransferStoreWasmExports {
  work_run_transfer_store_constants(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_store_reply_gate(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_store_normalize_email(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_store_row(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_store_recipient_offer(input: number, length: number, out: number, outLength: number): number
  work_run_transfer_store_claimed_row(input: number, length: number, out: number, outLength: number): number
}
