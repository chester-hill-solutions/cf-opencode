/** Wasm export signatures for branch-receipt decisions. */
export interface BranchReceiptWasmExports {
  branch_receipt(input: number, length: number, out: number, outLength: number): number
}
