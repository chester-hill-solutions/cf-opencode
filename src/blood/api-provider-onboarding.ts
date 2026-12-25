import { callJson, wasm } from "./runtime.js"

export interface ProviderOnboardingReplyJson {
  action: "proceed" | "reply"
  status: number
  body: string
}

export interface ProviderOnboardingDebugGateJson {
  action: "fetch" | "empty"
  status: number
  body: string
}

export interface ProviderOnboardingFailureJson {
  status: number
  body: string
}

export interface ProviderOnboardingStatusJson {
  connected: boolean
}

export interface ProviderOnboardingRouteJson {
  blocksSettingsRestart: boolean
  path: string
  action: "integrations" | "models" | "proxy"
  modelDirectory: string
}

export interface ProviderOnboardingProxyPlanJson {
  url: string
  method: string
  controlPort: number
  timeoutMs: number
  readBody: boolean
}

export interface ProviderOnboardingResponsePlanJson {
  pauseServer: boolean
  deleteHeaders: string[]
  body: "bytes" | "empty"
}

export interface ProviderOnboardingDebugResultJson {
  session: unknown
  integrations: unknown[]
  providers: unknown[]
  models: unknown[]
}

export type ProviderOnboardingFailureOperation = "credentials" | "status" | "diagnostics" | "onboarding"

export const providerOnboardingBackend = {
  providerOnboardingCredentialsGate(input: { identityKey: string; method: string }): ProviderOnboardingReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.provider_onboarding_credentials_gate(p, l, o, ol))
  },
  providerOnboardingFilterCredentials<T>(input: { credentials: T[] }): T[] {
    return callJson<T[]>(input, (p, l, o, ol) => wasm.provider_onboarding_filter_credentials(p, l, o, ol))
  },
  providerOnboardingStatusGate(input: { identityKey: string; method: string }): ProviderOnboardingReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.provider_onboarding_status_gate(p, l, o, ol))
  },
  providerOnboardingStatusResult(input: { integrations: unknown }): ProviderOnboardingStatusJson {
    return callJson(input, (p, l, o, ol) => wasm.provider_onboarding_status_result(p, l, o, ol))
  },
  providerOnboardingDebugGate(input: { sessionID: unknown }): ProviderOnboardingDebugGateJson {
    return callJson(input, (p, l, o, ol) => wasm.provider_onboarding_debug_gate(p, l, o, ol))
  },
  providerOnboardingDebugProjection(input: {
    session: unknown
    integrations: unknown
    providers: unknown
    models: unknown
  }): ProviderOnboardingDebugResultJson {
    return callJson(input, (p, l, o, ol) => wasm.provider_onboarding_debug_projection(p, l, o, ol))
  },
  providerOnboardingRoute(input: { identityKey: string; pathname: string; method: string }): ProviderOnboardingRouteJson {
    return callJson(input, (p, l, o, ol) => wasm.provider_onboarding_route(p, l, o, ol))
  },
  providerOnboardingProxyPlan(input: { path: string; method: string }): ProviderOnboardingProxyPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.provider_onboarding_proxy_plan(p, l, o, ol))
  },
  providerOnboardingResponsePlan(input: { path: string; status: number; byteLength: number }): ProviderOnboardingResponsePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.provider_onboarding_response_plan(p, l, o, ol))
  },
  providerOnboardingFailureReply(input: {
    operation: ProviderOnboardingFailureOperation
    error?: string
  }): ProviderOnboardingFailureJson {
    return callJson(
      { operation: input.operation, error: input.error ?? "" },
      (p, l, o, ol) => wasm.provider_onboarding_failure_reply(p, l, o, ol),
    )
  },
}
