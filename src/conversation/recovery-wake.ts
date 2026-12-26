import { dispatchedReservation, originalRetry, ownsAdmission, scheduleOriginal, wake, Wake } from "../blood/conversation-wakes"
import { staleAction } from "../lifecycle"
import { logEvent } from "../log"
import type { ConversationStore } from "../state"
import type { ConversationJobPayload } from "./job-descriptors"
import type { ConversationRuntimeUpgrades } from "./runtime-upgrades"
import type { ConversationScheduler } from "./scheduler"

interface RecoveryHost {
  store: ConversationStore
  scheduler: ConversationScheduler
  runtimeUpgrades: ConversationRuntimeUpgrades
  storage: DurableObjectStorage
  busy(): boolean
  pollMs: number
}

/** Recheck admission ownership in the same transaction that schedules its retry. */
export async function processRecoveryWake(host: RecoveryHost, payload: ConversationJobPayload): Promise<{ rescheduleAt: number } | undefined> {
  if (wake(Wake.Current, Boolean(await host.scheduler.isCurrent(payload))) === Wake.Stop ||
    wake(Wake.Upgrade, Boolean(await host.runtimeUpgrades.hasPending())) === Wake.Stop) return undefined
  const state = await host.store.get()
  if (wake(Wake.Reason, payload.reason === "stale-admission-recovery") === Wake.Admitting) {
    if (!ownsAdmission(state, payload)) return undefined
    if (host.busy()) return { rescheduleAt: Date.now() + host.pollMs }
    if (wake(Wake.Stale, staleAction(state, Date.now(), false) === "admission") === Wake.Stop) return undefined
    const retry = originalRetry(state)
    await host.storage.transaction(async () => {
      const current = await host.store.get()
      if (!ownsAdmission(current, payload)) return
      await host.store.patch({
        admissionID: undefined,
        admissionStartedAt: undefined,
        phase: wake(Wake.PatchHead, Boolean(current.queue?.[0])) === Wake.Queued ? "queued" : "idle",
      })
      if (scheduleOriginal(current, retry)) await host.scheduler.schedule("admission:retry", retry.retryAt, {
        queueID: retry.queueID,
        reason: "queued-after-stale-admission",
      })
    })
    logEvent("admission.stale")
    return undefined
  }
  const reservation = dispatchedReservation(state, payload)
  if (!reservation) return undefined
  if (host.busy()) return { rescheduleAt: Date.now() + host.pollMs }
  await host.scheduler.restoreDispatchedObservation(payload)
  return undefined
}
