/**
 * One `lease:renew` step. Kept out of the Durable Object so the adopt, release
 * and renew decisions can be tested without a container.
 */
import { leaseRenewalBackend as backend } from "../blood/api-lease-renewal"
import type {
  ConversationLeaseRenewalInputJson,
  ConversationLeaseRenewalPlanJson,
  ConversationLeaseRenewalStepJson,
} from "../blood/api-lease-renewal"

export interface LeaseRenewalPorts {
  status(): Promise<unknown | undefined>
  ensureHeld(): Promise<void>
  releaseUnused(): Promise<boolean>
  maintain(): Promise<void>
  nativeEnabled(): boolean
  containerRunning: boolean | undefined
  /** A held lease whose holder has no close intent can still become idle. */
  beforeRenew?(): Promise<void>
}

function resolvePlan(
  ports: LeaseRenewalPorts,
  reason: string | undefined,
  existing: unknown | undefined,
): ConversationLeaseRenewalPlanJson {
  const present = existing !== undefined
  const initial: ConversationLeaseRenewalInputJson = { present, reason: reason ?? null }
  if (present) initial.containerRunning = ports.containerRunning ?? null
  let nativeEnabled = false
  let plan = backend.conversationLeaseRenewalPlan(initial)
  // Blood asks for each lazily-read port only when the adoption branch needs it.
  if (plan.action === "need-native") {
    nativeEnabled = ports.nativeEnabled()
    plan = backend.conversationLeaseRenewalPlan({
      present: false,
      reason: reason ?? null,
      nativeEnabled,
    })
  }
  if (plan.action === "need-running") {
    plan = backend.conversationLeaseRenewalPlan({
      present: false,
      reason: reason ?? null,
      nativeEnabled,
      containerRunning: ports.containerRunning ?? null,
    })
  }
  return plan
}

function runStep(ports: LeaseRenewalPorts, step: ConversationLeaseRenewalStepJson): Promise<unknown> {
  if (step === "beforeRenew") return ports.beforeRenew?.() ?? Promise.resolve()
  if (step === "ensureHeld") return ports.ensureHeld()
  if (step === "releaseUnused") return ports.releaseUnused()
  return ports.maintain()
}

function applyPlan(ports: LeaseRenewalPorts, steps: readonly ConversationLeaseRenewalStepJson[]): Promise<void> {
  return steps
    .reduce<Promise<unknown>>((previous, step) => previous.then(() => runStep(ports, step)), Promise.resolve())
    .then(() => undefined)
}

export async function renewConversationLease(
  ports: LeaseRenewalPorts,
  reason: string | undefined,
): Promise<undefined> {
  const existing = await ports.status()
  const plan = resolvePlan(ports, reason, existing)
  await applyPlan(ports, plan.steps)
  return undefined
}
