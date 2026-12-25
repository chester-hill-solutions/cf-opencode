import { callJson, wasm } from "./runtime.js"

export type ConversationLeaseRenewalStepJson = "beforeRenew" | "ensureHeld" | "releaseUnused" | "maintain"

export interface ConversationLeaseRenewalPlanJson {
  action: "return" | "need-native" | "need-running" | "adopt" | "release-unused" | "maintain"
  steps: ConversationLeaseRenewalStepJson[]
}

export interface ConversationLeaseRenewalInputJson {
  present: boolean
  reason?: string | null
  nativeEnabled?: boolean
  containerRunning?: boolean | null
}

export const leaseRenewalBackend = {
  conversationLeaseRenewalPlan(input: ConversationLeaseRenewalInputJson): ConversationLeaseRenewalPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_lease_renewal_plan(p, l, o, ol))
  },
}
