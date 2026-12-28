/** Wasm export signatures for conversation accounting cutover decisions. */
export interface AccountingCutoverWasmExports {
  accounting_cutover_proof_check(input: number, length: number, out: number, outLength: number): number
  accounting_cutover_log_row(input: number, length: number, out: number, outLength: number): number
  accounting_cutover_log_finish(input: number, length: number, out: number, outLength: number): number
  accounting_cutover_inspect_decide(input: number, length: number, out: number, outLength: number): number
  accounting_cutover_preview_build(input: number, length: number, out: number, outLength: number): number
  accounting_cutover_preview_plan(input: number, length: number, out: number, outLength: number): number
  accounting_cutover_preview_response(input: number, length: number, out: number, outLength: number): number
  accounting_cutover_apply_ledger(input: number, length: number, out: number, outLength: number): number
  accounting_cutover_apply_plan(input: number, length: number, out: number, outLength: number): number
  accounting_cutover_apply_response(input: number, length: number, out: number, outLength: number): number
  accounting_cutover_error_response(input: number, length: number, out: number, outLength: number): number
}
