/** Wasm export signatures for agent tool decisions. */
export interface AgentToolsWasmExports {
  agent_tool_route_matches(input: number, length: number): number
  agent_tool_route_key(input: number, length: number, out: number, outLength: number): number
  agent_tool_route_target(input: number, length: number, out: number, outLength: number): number
  agent_tool_route_omit_body(input: number, length: number, second: number): number
  agent_tools_constants(input: number, length: number, out: number, outLength: number): number
  agent_tools_path(input: number, length: number): number
  agent_tools_dispatch(input: number, length: number, out: number, outLength: number): number
  agent_tools_publish_plan(input: number, length: number, out: number, outLength: number): number
  agent_tools_commit_plan(input: number, length: number, out: number, outLength: number): number
  agent_tools_credential_plan(input: number, length: number, out: number, outLength: number): number
  agent_tools_code_chat_plan(input: number, length: number, out: number, outLength: number): number
  agent_tools_github_request(input: number, length: number, out: number, outLength: number): number
  agent_tools_tree_plan(input: number, length: number, out: number, outLength: number): number
  agent_tools_tree_result(input: number, length: number, out: number, outLength: number): number
  agent_tools_line_count_plan(input: number, length: number, out: number, outLength: number): number
  agent_tools_line_count_result(input: number, length: number, out: number, outLength: number): number
  agent_tools_viewer_login(input: number, length: number, out: number, outLength: number): number
  agent_tools_comment_plan(input: number, length: number, out: number, outLength: number): number
  agent_tools_comment_result(input: number, length: number, out: number, outLength: number): number
  agent_tools_triage_request(input: number, length: number, out: number, outLength: number): number
  agent_tools_verify_first(input: number, length: number, out: number, outLength: number): number
  agent_tools_verify_second(input: number, length: number, out: number, outLength: number): number
  agent_tools_priority_ids_plan(input: number, length: number, out: number, outLength: number): number
  agent_tools_stored_priority_plan(input: number, length: number, out: number, outLength: number): number
  agent_tools_priority_ids_result(input: number, length: number, out: number, outLength: number): number
  agent_tools_stored_priority_result(input: number, length: number, out: number, outLength: number): number
  agent_tools_priority_start(input: number, length: number, out: number, outLength: number): number
  agent_tools_priority_failure(input: number, length: number, out: number, outLength: number): number
  agent_tools_priority_after_write(input: number, length: number, out: number, outLength: number): number
  agent_tools_priority_outcome(input: number, length: number, out: number, outLength: number): number
  agent_tools_publish_binding(input: number, length: number, out: number, outLength: number): number
  agent_tools_publish_token(input: number, length: number, out: number, outLength: number): number
  agent_tools_publish_ref(input: number, length: number, out: number, outLength: number): number
  agent_tools_publish_tree_missing(input: number, length: number, out: number, outLength: number): number
  agent_tools_publish_result(input: number, length: number, out: number, outLength: number): number
  agent_tools_triage_notice(input: number, length: number, out: number, outLength: number): number
}
