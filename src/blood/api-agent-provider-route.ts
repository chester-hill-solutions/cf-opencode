import { bool, callJson, callOut, wasm } from "./runtime.js"

interface ProviderRouteConstants {
  path: "/agent-providers"
  revision: "x-aboiteau-provider-revision"
  live: "x-aboiteau-live-model"
  limit: number
  timeout: number
  unsupported: { status: 400; body: { error: string } }
  unavailable: { status: 503; body: { error: string; field: "model" } }
}

export type ProviderSubmission = "key" | "oauth" | "status" | "complete" | "discard"
export interface ProviderRoutePlan {
  operation: "reject" | "models" | "integrations" | "cancel" | "disconnect" | ProviderSubmission
  integrationID: string
  attemptID: string
  replace: string
  refresh: boolean
}

interface ProviderBodyFacts {
  operation: ProviderSubmission
  fields: number
  hasReplace: boolean
  replace: string
  device: boolean
  keyLength: number
  codeLength: number
}

export const agentProviderRouteBackend = {
  agentProviderConstants(): ProviderRouteConstants {
    return JSON.parse(callOut(wasm.agent_provider_constants)) as ProviderRouteConstants
  },
  agentProviderPlan(method: string, path: string, refresh: boolean): ProviderRoutePlan {
    return callJson({ method, path, refresh }, wasm.agent_provider_route)
  },
  agentProviderAccept(facts: ProviderBodyFacts): boolean {
    return callJson(facts, wasm.agent_provider_body)
  },
  agentProviderModel(input:
    | { stage: "save"; current: boolean; valid: boolean; changed: boolean }
    | { stage: "approval"; ok: boolean }
    | { stage: "list"; ok: boolean; matches: boolean }
  ): "probe" | "put" | "unavailable" | "revision" | "empty" | "read" {
    return callJson(input, wasm.agent_provider_model)
  },
  agentProviderSelect(enabled: boolean, matches?: boolean): boolean {
    return bool(wasm.agent_provider_select(Number(enabled), Number(matches !== undefined), Number(matches === true)))
  },
}
