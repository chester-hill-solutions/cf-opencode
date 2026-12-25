/** Wasm export signatures for automation webhook route decisions. */
export interface AutomationWebhookRouteWasmExports {
  automation_webhook_route_constants(input: number, length: number, out: number, outLength: number): number
  automation_webhook_signing_plan(input: number, length: number, out: number, outLength: number): number
  automation_webhook_credential_path(input: number, length: number, out: number, outLength: number): number
  automation_webhook_route_token(input: number, length: number, out: number, outLength: number): number
  automation_webhook_source(input: number, length: number, out: number, outLength: number): number
  automation_webhook_error_plan(input: number, length: number, out: number, outLength: number): number
  automation_webhook_ingress_plan(input: number, length: number, out: number, outLength: number): number
  automation_webhook_proof(input: number, length: number, out: number, outLength: number): number
  automation_webhook_signature_prefix(input: number, length: number, out: number, outLength: number): number
  automation_webhook_payload(input: number, length: number, out: number, outLength: number): number
  automation_webhook_management_plan(input: number, length: number, out: number, outLength: number): number
  automation_webhook_settings_body_plan(input: number, length: number, out: number, outLength: number): number
}
