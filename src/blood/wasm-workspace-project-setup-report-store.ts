/** Wasm export signatures for workspace project setup report store decisions. */
export interface WorkspaceProjectSetupReportStoreWasmExports {
  workspace_project_setup_report_store_constants(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_report_store_key(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_report_store_key_gate(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_report_store_ack(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_report_store_record(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_report_store_record_probe(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_report_store_record_finalize(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_report_store_intent_matches(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_report_store_binding_matches(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_report_store_retain_gate(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_report_store_replay_gate(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_report_store_retain_capacity(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_report_store_list_capacity(input: number, length: number, out: number, outLength: number): number
  workspace_project_setup_report_store_clear_plan(input: number, length: number, out: number, outLength: number): number
}
