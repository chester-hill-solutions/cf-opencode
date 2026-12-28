/** Wasm export signatures for provider-onboarding decisions. */
export interface ProviderOnboardingWasmExports {
  provider_onboarding_credentials_gate(input: number, length: number, out: number, outLength: number): number
  provider_onboarding_filter_credentials(input: number, length: number, out: number, outLength: number): number
  provider_onboarding_status_gate(input: number, length: number, out: number, outLength: number): number
  provider_onboarding_status_result(input: number, length: number, out: number, outLength: number): number
  provider_onboarding_debug_gate(input: number, length: number, out: number, outLength: number): number
  provider_onboarding_debug_projection(input: number, length: number, out: number, outLength: number): number
  provider_onboarding_route(input: number, length: number, out: number, outLength: number): number
  provider_onboarding_proxy_plan(input: number, length: number, out: number, outLength: number): number
  provider_onboarding_response_plan(input: number, length: number, out: number, outLength: number): number
  provider_onboarding_failure_reply(input: number, length: number, out: number, outLength: number): number
}
