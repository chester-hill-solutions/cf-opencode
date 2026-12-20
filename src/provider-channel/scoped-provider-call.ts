import type { AgentRef } from "../tenancy"
import type { Charge } from "./types"

/** Host-neutral scope shared by provider broker adapters. The adapter supplies
 * the live check; these fields bind that check to one principal and attempt. */
export type ScopedProviderCall = Readonly<{
  conversationID: string
  principal: AgentRef
  audience: "provider"
  model: string
  operationID: string
  revision: number
}>

export type ProviderAttemptOutcome<Result> =
  | { outcome: "reported"; result: Result; charge: Charge }
  | { outcome: "rejected" | "unknown" }

export type ProviderAttemptResult<Result> =
  | { outcome: "reported"; result: Result }
  | { outcome: "rejected" | "unknown" }
  | { outcome: "refused"; status: number }

export type ProviderHold<Hold> = { kind: "reserved"; hold: Hold } | { kind: "refused"; status: number }

/**
 * Coordinate one scoped provider effect independently of its host runtime.
 * The transport must await `beforeSend` at the actual network boundary. A
 * reported result without that successful check is unresolved, never usage.
 */
export async function runScopedProviderCall<Hold, Result>(input: {
  scope: ScopedProviderCall
  admit(scope: ScopedProviderCall): Promise<boolean>
  reserve(scope: ScopedProviderCall): Promise<ProviderHold<Hold>>
  beforeSend(scope: ScopedProviderCall): Promise<boolean>
  infer(scope: ScopedProviderCall, beforeSend: () => Promise<boolean>): Promise<ProviderAttemptOutcome<Result>>
  settle(scope: ScopedProviderCall, hold: Hold, sourceID: string, charge?: Charge): Promise<void>
}): Promise<ProviderAttemptResult<Result>> {
  const { scope } = input
  if (!await input.admit(scope).catch(() => false)) return { outcome: "refused", status: 403 }
  const reserved = await input.reserve(scope)
  if (reserved.kind === "refused") return { outcome: "refused", status: reserved.status }

  let checked = false
  let allowed = false
  const beforeSend = async () => {
    if (checked) return false
    checked = true
    allowed = await input.beforeSend(scope).catch(() => false)
    return allowed
  }
  const outcome = await input.infer(scope, beforeSend)
  if (outcome.outcome === "unknown" || (outcome.outcome === "reported" && (!checked || !allowed))) {
    return { outcome: "unknown" }
  }

  if (outcome.outcome === "reported") {
    await input.settle(scope, reserved.hold, scope.operationID, outcome.charge)
    return { outcome: "reported", result: outcome.result }
  }
  await input.settle(scope, reserved.hold, scope.operationID)
  return { outcome: "rejected" }
}
