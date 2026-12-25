/** Wasm export signatures for workspace project setup source decisions. */
export interface WorkspaceProjectSetupSourceWasmExports {
  workspace_project_setup_source_plan(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_source_identity_gate(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_source_require_file(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_source_stream_gate(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_source_blob_length_gate(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_source_blob_content_gate(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_source_object_plan(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_source_object_oid_gate(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_source_matches_intent(input: number, length: number, out: number, outLength: number): number
}