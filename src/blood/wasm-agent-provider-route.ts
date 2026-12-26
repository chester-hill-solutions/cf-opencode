export interface AgentProviderRouteWasmExports {
  agent_provider_constants(out: number, outLength: number): number
  agent_provider_route(input: number, length: number, out: number, outLength: number): number
  agent_provider_body(input: number, length: number, out: number, outLength: number): number
  agent_provider_model(input: number, length: number, out: number, outLength: number): number
  agent_provider_select(enabled: number, approving: number, matches: number): number
}
