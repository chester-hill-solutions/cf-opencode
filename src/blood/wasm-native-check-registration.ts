/** Wasm export signatures for native-check registration decisions. */
export interface NativeCheckRegistrationWasmExports {
  native_check_registration_plan(input: number, length: number, out: number, outLength: number): number
  native_check_maintenance_plan(input: number, length: number, out: number, outLength: number): number
  native_check_maintenance_step(input: number, length: number, out: number, outLength: number): number
  native_check_connect_plan(input: number, length: number, out: number, outLength: number): number
  native_check_revoke_gate(input: number, length: number, out: number, outLength: number): number
  native_check_revoke_plan(input: number, length: number, out: number, outLength: number): number
  native_check_revoke_result(input: number, length: number, out: number, outLength: number): number
  native_check_passive_route(input: number, length: number, out: number, outLength: number): number
}
