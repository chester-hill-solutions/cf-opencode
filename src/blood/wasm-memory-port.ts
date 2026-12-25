/** Wasm export signatures for memory-port request and projection decisions. */
export interface MemoryPortWasmExports {
  memory_port_constants(out: number, outLength: number): number
  memory_port_context_url(input: number, length: number, out: number, outLength: number): number
  memory_port_context_result(input: number, length: number, out: number, outLength: number): number
  memory_port_remember_body(input: number, length: number, out: number, outLength: number): number
  memory_port_forget_body(input: number, length: number, out: number, outLength: number): number
  memory_port_write_outcome(input: number, length: number, out: number, outLength: number): number
  memory_port_render_context(input: number, length: number, out: number, outLength: number): number
}
