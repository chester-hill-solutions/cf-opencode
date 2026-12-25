/** Wasm export signatures for runtime-access decisions. */
export interface RuntimeAccessWasmExports {
  runtime_access_warm_gate(input: number, length: number, out: number, outLength: number): number
  runtime_access_ready_match(input: number, length: number, out: number, outLength: number): number
}
