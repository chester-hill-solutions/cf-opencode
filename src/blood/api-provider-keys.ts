import { callJson, wasm } from "./runtime.js"

type KeyFacts =
  | { stage: "manage"; method: string; valid: boolean; matched: boolean }
  | { stage: "owner"; matched: boolean }
  | { stage: "snapshot"; matched: boolean; available: boolean }
  | { stage: "credential"; count: number; valid: boolean }
  | { stage: "bearer"; valid: boolean }
  | { stage: "grant"; valid: boolean; status: number }
  | { stage: "mutate"; method: string; valid: boolean; matched: boolean; count: number;
      revisionLength?: number; nameLength?: number; setting?: string; mode?: string; available?: boolean; days?: number; limit?: number }
  | { stage: "active"; matched: boolean; now: number; expiresAt: number }
  | { stage: "issue"; now: number; days: number }
  | { stage: "list"; now: number; window: number; count: number }
  | { stage: "access"; setting: string; mode: string; brokered: boolean; available: boolean }
  | { stage: "meter"; now: number; window: number; matched: boolean; count: number; limit: number }

export interface ProviderKeyPlan {
  action: "inspect" | "list" | "manage" | "allow" | "reject" | "use" | "skip" | "check" | "grant" | "forward"
    | "revoke" | "issue" | "isolate" | "keep" | "prune" | "store" | "meter" | "reset" | "append"
  status: number
  code: string
  message: string
  window: number
  expiresAt: number
  usedToday: number
}

export const providerKeysBackend = {
  providerKeyModes(setting: string): { model: boolean; agent: boolean; brokered: boolean } {
    return callJson(setting, wasm.provider_keys_modes)
  },
  providerKeyPlan(facts: KeyFacts): ProviderKeyPlan {
    return callJson(facts, wasm.provider_keys_plan)
  },
}
