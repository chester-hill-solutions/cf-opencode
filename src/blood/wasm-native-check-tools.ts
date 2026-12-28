/** Wasm export signatures for OpenCode native-check tool decisions. */
export interface NativeCheckToolsWasmExports {
  native_check_tools_identity(input: number, length: number, out: number, outLength: number): number
  native_check_tools_input(input: number, length: number, out: number, outLength: number): number
  native_check_tools_plan(input: number, length: number, out: number, outLength: number): number
}
