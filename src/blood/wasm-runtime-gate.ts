/** Wasm export signatures for runtime use/exclusive gate decisions. */
export interface RuntimeGateWasmExports {
  runtime_gate_acquire(input: number, length: number, out: number, outLength: number): number
  runtime_gate_release(input: number, length: number, out: number, outLength: number): number
}
