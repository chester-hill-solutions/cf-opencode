/** Wasm export signatures for repository import decisions. */
export interface RepositoryImportWasmExports {
  repository_import_constants(input: number, length: number, out: number, outLength: number): number
  repository_import_status_gate(input: number, length: number, out: number, outLength: number): number
  repository_import_valid_scope(input: number, length: number, out: number, outLength: number): number
  repository_import_valid_peer_token(input: number, length: number, out: number, outLength: number): number
  repository_import_parse_response(input: number, length: number, out: number, outLength: number): number
  repository_import_matches_scope(input: number, length: number, out: number, outLength: number): number
  repository_import_state_gate(input: number, length: number, out: number, outLength: number): number
  repository_import_identity_gate(input: number, length: number, out: number, outLength: number): number
  repository_import_receipt_gate(input: number, length: number, out: number, outLength: number): number
  repository_import_request_plan(input: number, length: number, out: number, outLength: number): number
  repository_import_revision_input(input: number, length: number, out: number, outLength: number): number
  repository_import_revision_id(input: number, length: number, out: number, outLength: number): number
  repository_import_verify_revision(input: number, length: number, out: number, outLength: number): number
  repository_import_persist_gate(input: number, length: number, out: number, outLength: number): number
}
