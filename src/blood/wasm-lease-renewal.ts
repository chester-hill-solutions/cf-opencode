/** Wasm export signatures for lease-renewal plan decisions. */
export interface LeaseRenewalWasmExports {
  conversation_lease_renewal_plan(input: number, length: number, out: number, outLength: number): number
}
