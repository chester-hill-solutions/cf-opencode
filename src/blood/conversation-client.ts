import { ClientError } from "@opencode/client"
import { AccountingPolicyError } from "../accounting-policy.js"
import { IdleClosePendingError } from "../conversation/idle-close.js"
import { ProviderRepairError } from "../conversation/provider-repair.js"
import { WorkspaceMaintenanceError } from "../conversation/workspace-lifecycle.js"
import type { ConversationState } from "../conversation-state.js"
import { WorkspaceRepositoryConflictError } from "../workspace-repository.js"
import { wasm } from "./runtime.js"
import { ClientStep as Step } from "./wasm-conversation-client.js"

export { Step }
export const decide = wasm.conversation_client
export const recycleClient = (failures: number) => Boolean(wasm.conversation_client_recycle(failures))

// Keep each instanceof lazy: even a prototype lookup can throw.
export function countFailure(error: unknown, recover: boolean) {
  let step = decide(Step.Accounting, error instanceof AccountingPolicyError)
  if (step === Step.Closing) step = decide(step, error instanceof IdleClosePendingError)
  if (step === Step.Conflict) step = decide(step, error instanceof WorkspaceRepositoryConflictError)
  if (step === Step.Provider) step = decide(step, error instanceof ProviderRepairError)
  if (step === Step.Workspace) step = decide(step, error instanceof WorkspaceMaintenanceError)
  if (step === Step.Recover) step = decide(step, Boolean(recover))
  return rejection(step, error) === Step.Count
}

function rejection(step: Step, error: unknown) {
  if (step === Step.Client) step = decide(step, error instanceof ClientError)
  if (step === Step.Transport) step = decide(step, (error as ClientError).reason === "Transport")
  if (step === Step.Error) step = decide(step, error instanceof Error)
  if (step === Step.Timeout) step = decide(step, Boolean((error as Error).message.includes("did not become ready")))
  return step
}

export function syncBlocked(state: ConversationState, active: () => boolean) {
  let step = decide(Step.Idle, (state.phase ?? "idle") === "idle")
  if (step === Step.Queue) step = decide(step, Boolean(state.queue?.length))
  if (step === Step.Reservation) step = decide(step, Boolean(state.budgetReservation))
  if (step === Step.Settlement) step = decide(step, Boolean(state.settlementError))
  if (step === Step.Activity) step = decide(step, active())
  return step === Step.Blocked
}

export function pendingSync(results: boolean[]) {
  let step = decide(Step.Upgrade, Boolean(results[0]))
  if (step === Step.RepairPending) step = decide(step, Boolean(results[1]))
  if (step === Step.Lifecycle) step = decide(step, Boolean(results[2]))
  return step === Step.Blocked
}

export function hasContainer<T>(container: T): container is NonNullable<T> {
  return decide(Step.Container, Boolean(container)) === Step.Unbound
}

export function imageBinding(value: unknown) {
  const step = decide(Step.Unbound, value === undefined)
  return step === Step.Evented ? decide(step, value === "evented") : step
}

export function releaseStopped(stopped: boolean) {
  return decide(Step.Stopped, Boolean(stopped)) === Step.Release
}
