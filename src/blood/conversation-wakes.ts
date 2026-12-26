import type { ConversationState, QueuedMessage } from "../conversation-state.js"
import type { ConversationJobPayload } from "../conversation/job-descriptors.js"
import { queueRetryDelay } from "../queue.js"
import { checkpointsBackend } from "./api-checkpoints.js"
import { wasm } from "./runtime.js"
import { Wake } from "./wasm-conversation-wakes.js"

export { Wake }
export const wake = wasm.conversation_wake
const retryMs = checkpointsBackend.checkpointsConstants().retryMs

function hasHead(state: ConversationState, step: Wake.Head | Wake.OriginalHead):
  state is ConversationState & { queue: [QueuedMessage, ...QueuedMessage[]] } {
  return wake(step, Boolean(state.queue?.[0])) !== Wake.Stop
}

// Keep the original getter expressions: Bun includes them in errors if a head vanishes between reads.
export function admissionDeadline(state: ConversationState, payload: ConversationJobPayload) {
  if (wake(Wake.QueueID, Boolean(payload.queueID)) !== Wake.Head || !hasHead(state, Wake.Head)) return
  if (wake(Wake.HeadID, state.queue?.[0].id === payload.queueID) === Wake.Stop) return
  return state.queue?.[0].nextAttemptAt ?? 0
}

export function afterDrain(after: ConversationState, payload: ConversationJobPayload, poll: number) {
  if (!hasHead(after, Wake.Head)) return
  if (wake(Wake.HeadID, after.queue?.[0].id === payload.queueID) === Wake.Stop) return
  return { rescheduleAt: Math.max(after.queue[0].nextAttemptAt ?? 0, Date.now() + queueRetryDelay(after, poll)) }
}

export function checkpointDeadline(state: ConversationState) {
  const step = wake(Wake.Pending, Boolean(state.checkpointPending))
  if (step === Wake.Stop) return
  const due = state.checkpointRetryAt ?? Date.now() + retryMs
  return { due, patch: wake(step, Boolean(state.checkpointRetryAt)) === Wake.Patch }
}

export function ownsAdmission(state: ConversationState, payload: ConversationJobPayload) {
  let step = wake(Wake.Admitting, (state.phase ?? "idle") === "admitting")
  if (step === Wake.Dispatched) step = wake(step, Boolean(state.budgetReservation?.dispatched))
  if (step === Wake.AdmissionID) step = wake(step, Boolean(payload.admissionID))
  if (step === Wake.SameAdmission) step = wake(step, state.admissionID === payload.admissionID)
  return step === Wake.Proceed
}

export function originalRetry(state: ConversationState) {
  const queueID = state.queue?.[0]?.id
  const retryAt = hasHead(state, Wake.OriginalHead) ? Math.max(state.queue?.[0].nextAttemptAt ?? 0, Date.now()) : undefined
  return { queueID, retryAt }
}

export function scheduleOriginal(state: ConversationState, retry: ReturnType<typeof originalRetry>):
  retry is { queueID: string; retryAt: number } {
  let step = wake(Wake.RemainingHead, Boolean(state.queue?.[0]))
  if (step === Wake.OriginalID) step = wake(step, Boolean(retry.queueID))
  if (step === Wake.OriginalTime) step = wake(step, retry.retryAt !== undefined)
  return step === Wake.Proceed
}

export function dispatchedReservation(state: ConversationState, payload: ConversationJobPayload) {
  const reservation = state.budgetReservation
  let step = wake(Wake.Reservation, Boolean(reservation?.dispatched))
  if (step === Wake.SameReservation && reservation) step = wake(step, reservation.reservationID === payload.reservationID)
  if (step === Wake.SameDate && reservation) step = wake(step, reservation.date === payload.reservationDate)
  return step === Wake.WakeRecovery ? reservation : undefined
}

export function busy(step: Wake, admission: () => boolean, pump: () => boolean, recovery: () => boolean) {
  if (step === Wake.WakeRecovery) step = wake(step, Boolean(recovery()))
  if (step === Wake.WakeAdmission || step === Wake.RetryAdmission) step = wake(step, Boolean(admission()))
  if (step === Wake.WakePump || step === Wake.RetryPump) step = wake(step, Boolean(pump()))
  if (step === Wake.RetryRecovery) step = wake(step, Boolean(recovery()))
  return step === Wake.Poll
}

export function shouldResume(state: ConversationState) {
  const phase = state.phase ?? "idle"
  const step = wake(Wake.Running, phase === "running")
  return step === Wake.Settling && wake(step, phase === "settling") === Wake.Resume
}

export type RuntimeProbe = Wake.IdleBusy | Wake.CheckBusy | Wake.RepairBusy | Wake.RepositoryBusy

export async function runtimeBusy(probe: RuntimeProbe, observe: {
  activity(): boolean
  onboarding(): boolean
  idleJobs(): boolean
  jobs(): boolean
  ready(): boolean
  generation(): boolean
  running(): boolean
  upgrade(): Promise<boolean>
  repair(): Promise<boolean>
}) {
  let step = wake(probe, observe.activity())
  if (step === Wake.Onboarding) step = wake(step, observe.onboarding())
  if (step === Wake.IdleJobs) step = wake(step, observe.idleJobs())
  if (step === Wake.RepairJobs) step = wake(step, observe.jobs())
  if (step === Wake.RepositoryReady) step = wake(step, observe.ready())
  if (step === Wake.RepositoryGeneration) step = wake(step, observe.generation())
  if (step === Wake.RepositoryRunning) step = wake(step, observe.running())
  if (step === Wake.IdleUpgrade || step === Wake.PendingUpgrade) step = wake(step, Boolean(await observe.upgrade()))
  if (step === Wake.PendingRepair) step = wake(step, Boolean(await observe.repair()))
  return step === Wake.Poll
}

export function runtimeRunning(transport: () => boolean, url: () => boolean, running: () => boolean | undefined) {
  let step = wake(Wake.Transport, transport())
  if (step === Wake.ContainerURL) step = wake(step, url())
  if (step === Wake.ContainerRunning) step = wake(step, running() === true)
  return step === Wake.Proceed
}

type RuntimeIdentity<T> = { ready: boolean; generation?: string; apiPort?: T }

export function checkWarm<T>(runtime: () => RuntimeIdentity<T>, token: () => boolean, running: () => boolean) {
  let step = wake(Wake.CheckReady, Boolean(runtime().ready))
  if (step === Wake.CheckPort) step = wake(step, Boolean(runtime().apiPort))
  if (step === Wake.CheckGeneration) step = wake(step, Boolean(runtime().generation))
  if (step === Wake.CheckToken) step = wake(step, token())
  if (step === Wake.CheckRunning) step = wake(step, running())
  return step === Wake.Proceed
}

export function warmGeneration(runtime: () => RuntimeIdentity<unknown>) {
  const step = wake(Wake.Ready, Boolean(runtime().ready))
  return step === Wake.Generation && wake(step, Boolean(runtime().generation)) === Wake.Proceed
}

export function repairPort<T>(runtime: () => RuntimeIdentity<T>, running: () => boolean) {
  if (!warmGeneration(runtime)) return
  return wake(Wake.RepairRunning, running()) === Wake.Proceed ? runtime().apiPort : undefined
}
