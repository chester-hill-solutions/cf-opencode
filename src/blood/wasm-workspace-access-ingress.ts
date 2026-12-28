/** Wasm export signatures for workspace access ingress decisions. */
export interface WorkspaceAccessIngressWasmExports {
  workspace_private_reply(configured: number, out: number, length: number): number
  workspace_private_reply_ack(input: number, length: number): number
  workspace_access_ingress_is_action(input: number, length: number): number
  workspace_access_ingress_action_plan(input: number, length: number, out: number, outLength: number): number
  workspace_access_ingress_channel_owns(input: number, length: number): number
  workspace_access_ingress_link_refusal(input: number, length: number, out: number, outLength: number): number
  workspace_access_ingress_target_path(input: number, length: number, out: number, outLength: number): number
  workspace_access_ingress_link_message(input: number, length: number, out: number, outLength: number): number
  workspace_access_ingress_page(input: number, length: number, out: number, outLength: number): number
  workspace_access_ingress_submission_type(input: number, length: number): number
  workspace_access_ingress_submission(input: number, length: number, out: number, outLength: number): number
  workspace_access_ingress_connect_route(input: number, length: number, out: number, outLength: number): number
  workspace_access_ingress_forward_plan(input: number, length: number, out: number, outLength: number): number
  workspace_access_ingress_submit_payload(input: number, length: number, out: number, outLength: number): number
  workspace_access_ingress_link_payload(input: number, length: number, out: number, outLength: number): number
}