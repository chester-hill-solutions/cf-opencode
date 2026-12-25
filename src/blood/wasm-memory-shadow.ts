/** Wasm export signatures for shadow-memory review decisions. */
export interface MemoryShadowWasmExports {
  memory_shadow_constants(out: number, outLength: number): number
  memory_shadow_config(input: number, length: number, out: number, outLength: number): number
  memory_shadow_record(input: number, length: number, out: number, outLength: number): number
  memory_shadow_list(input: number, length: number, out: number, outLength: number): number
  memory_shadow_append(input: number, length: number, out: number, outLength: number): number
}
