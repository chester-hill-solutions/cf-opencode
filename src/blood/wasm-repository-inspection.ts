/** Wasm export signatures for repository inspection conversation decisions. */
export interface RepositoryInspectionWasmExports {
  repository_inspection_constants(input: number, length: number, out: number, outLength: number): number
  repository_inspection_upgrade_gate(input: number, length: number, out: number, outLength: number): number
  repository_inspection_owner(input: number, length: number, out: number, outLength: number): number
  repository_inspection_owner_gate(input: number, length: number, out: number, outLength: number): number
  repository_inspection_active_grant(input: number, length: number, out: number, outLength: number): number
  repository_inspection_request_gate(input: number, length: number, out: number, outLength: number): number
  repository_inspection_apply_gate(input: number, length: number, out: number, outLength: number): number
  repository_inspection_client_gate(input: number, length: number, out: number, outLength: number): number
  repository_inspection_redirect_gate(input: number, length: number, out: number, outLength: number): number
  repository_inspection_redirect_plan(input: number, length: number, out: number, outLength: number): number
  repository_inspection_grant_plan(input: number, length: number, out: number, outLength: number): number
  repository_inspection_reply_plan(input: number, length: number, out: number, outLength: number): number
  repository_inspection_reply_gate(input: number, length: number, out: number, outLength: number): number
  repository_inspection_ack_plan(input: number, length: number, out: number, outLength: number): number
  repository_inspection_result_plan(input: number, length: number, out: number, outLength: number): number
}
