/** Wasm export signatures for startup-context decisions. */
export interface StartupContextWasmExports {
  startup_queued_source(input: number, length: number, out: number, outLength: number): number
  startup_observe(input: number, length: number, out: number, outLength: number): number
  startup_metadata(input: number, length: number, out: number, outLength: number): number
}
