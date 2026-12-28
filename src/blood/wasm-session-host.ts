/** Wasm export signatures for session-host wiring, payload and receipt decisions. */
export interface SessionHostWasmExports {
  session_host_plan(input: number, length: number, out: number, outLength: number): number
  session_host_native_submit(input: number, length: number, out: number, outLength: number): number
  session_host_receipt(input: number, length: number, out: number, outLength: number): number
}
