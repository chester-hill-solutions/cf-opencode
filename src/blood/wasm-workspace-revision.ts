/** Wasm export signatures for conversation workspace-revision decisions. */
export interface WorkspaceRevisionWasmExports {
  workspace_revision_submit_plan(input: number, length: number, out: number, outLength: number): number
  workspace_revision_session_plan(input: number, length: number, out: number, outLength: number): number
  workspace_revision_receipt_plan(input: number, length: number, out: number, outLength: number): number
  workspace_revision_binding_gate(input: number, length: number, out: number, outLength: number): number
  workspace_revision_checkout_gate(input: number, length: number, out: number, outLength: number): number
  workspace_revision_remote_gate(input: number, length: number, out: number, outLength: number): number
}
