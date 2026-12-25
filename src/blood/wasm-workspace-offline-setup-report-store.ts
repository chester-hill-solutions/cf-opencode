/** Wasm export signatures for offline setup report store decisions. */
export interface WorkspaceOfflineSetupReportStoreWasmExports {
  workspace_offline_setup_report_store_constants(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_report_store_retain_gate(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_report_store_config_gate(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_report_store_retain_plan(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_report_store_replay(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_report_store_retain_capacity(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_report_store_list_gate(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_report_store_list_row(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_report_store_save_plan(input: number, length: number, out: number, outLength: number): number
  workspace_offline_setup_report_store_clear_plan(input: number, length: number, out: number, outLength: number): number
}
