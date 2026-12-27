import { policyBackend as backend } from "./blood/api-policy"
import type { AgentPolicy, AgentPolicyBounds } from "./agent-preferences"
import type { HarnessSettings } from "./settings"

type Field = "allow" | "ask" | "deny" | "dailyBudgetUSD" | "maxContainers"
type Invalid = { error: string; field?: Field }

/** Legacy agent records have no writer provenance. Preserve all existing limits
 * until the operator explicitly changes them. Fresh agents use editable defaults. */
export function withAgentBounds(settings: HarnessSettings, stored: boolean): HarnessSettings {
  return backend.withAgentBounds<HarnessSettings>(settings, stored)
}

/** A change to the operator ceiling must never raise a tighter owner limit. */
export function withOperatorBounds(next: HarnessSettings, current: HarnessSettings, body: Record<string, unknown>): HarnessSettings {
  return backend.withOperatorBounds<HarnessSettings>(next, current, body)
}

export function parseOwnerPolicy(value: unknown, bounds?: AgentPolicyBounds): AgentPolicy | Invalid {
  const result = backend.parseOwnerPolicy<AgentPolicy>(value, bounds)
  if (!result.ok) {
    const error = result.error ?? "Send the complete policy."
    return result.field === undefined ? { error } : { error, field: result.field as Field }
  }
  return result.value as AgentPolicy
}

export function changedPolicy(next: AgentPolicy, current: AgentPolicy): Partial<AgentPolicy> {
  return backend.changedPolicy<Partial<AgentPolicy>>(next, current)
}
