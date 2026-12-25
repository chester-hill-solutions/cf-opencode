/** Wasm export signatures for provider-account decisions. */
export interface AgentProvidersWasmExports {
  agent_providers_fetch_gate(input: number, length: number, out: number, outLength: number): number
  agent_providers_browse_command(input: number, length: number): number
  agent_providers_queue_after(input: number, length: number, out: number, outLength: number): number
  agent_providers_failure_reply(input: number, length: number, out: number, outLength: number): number
  agent_providers_page_ready(input: number, length: number): number
  agent_providers_project_catalogue(input: number, length: number, out: number, outLength: number): number
  agent_providers_project_models(input: number, length: number, out: number, outLength: number): number
  agent_providers_load_gate(input: number, length: number): number
  agent_providers_renew_retry_at(input: number, length: number, out: number, outLength: number): number
  agent_providers_handle_plan(input: number, length: number, out: number, outLength: number): number
  agent_providers_read_plan(input: number, length: number, out: number, outLength: number): number
  agent_providers_connect_plan(input: number, length: number, out: number, outLength: number): number
  agent_providers_oauth_result(input: number, length: number, out: number, outLength: number): number
  agent_providers_poll_plan(input: number, length: number, out: number, outLength: number): number
  agent_providers_poll_status(input: number, length: number, out: number, outLength: number): number
  agent_providers_commit_plan(input: number, length: number, out: number, outLength: number): number
}
