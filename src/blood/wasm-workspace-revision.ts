/** Wasm export signatures for conversation workspace-revision decisions. */
export interface WorkspaceRevisionWasmExports {
  revision_snapshot_path(input: number, length: number): number
  revision_snapshot_mode(mode: number): number
  revision_snapshot_size(size: number, total: number): number
  revision_snapshot_count(count: number): number
  revision_snapshot_order(input: number, length: number, out: number, outLength: number): number
  revision_snapshot_object(size: number, prior: -1 | 0 | 1): number
  revision_snapshot_parent(parent: number, length: number, width: number): number
  revision_snapshot_identity(parent: number, length: number, width: number, revision: number, revisionLength: number, out: number, outLength: number): number
  revision_snapshot_tree(input: number, length: number, out: number, outLength: number): number
  workspace_revision_submit_plan(input: number, length: number, out: number, outLength: number): number
  workspace_revision_session_plan(input: number, length: number, out: number, outLength: number): number
  workspace_revision_receipt_plan(input: number, length: number, out: number, outLength: number): number
  workspace_revision_binding_gate(input: number, length: number, out: number, outLength: number): number
  workspace_revision_checkout_gate(input: number, length: number, out: number, outLength: number): number
  workspace_revision_remote_gate(input: number, length: number, out: number, outLength: number): number
}
