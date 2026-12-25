/** Wasm export signatures for OpenCode device credential decisions. */
export interface OpencodeDeviceWasmExports {
  opencode_device_is_credential(input: number, length: number): number
  opencode_device_credential_result(input: number, length: number, out: number, outLength: number): number
  opencode_device_renew_plan(input: number, length: number, out: number, outLength: number): number
  opencode_device_response_gate(input: number, length: number, out: number, outLength: number): number
  opencode_device_token(input: number, length: number, out: number, outLength: number): number
  opencode_device_apply(input: number, length: number, out: number, outLength: number): number
}
