import type { ConversationStore } from "../state"
import type { ConversationTransactionStorage } from "./mutation"
import type { ConversationScheduler } from "./scheduler"
import { projectStoredTurnObservation } from "./turn-deadline-observation"
import { scheduleCallerContinuation } from "./turn-retry-state"

type ObserveScheduler = Pick<ConversationScheduler, "schedule">

/** The bounded read-only observation the /state and /debug routes expose. */
export function turnObservation(store: ConversationStore, storage: ConversationTransactionStorage) {
  return projectStoredTurnObservation(store, storage, Date.now())
}

/**
 * Re-arm one exhausted retry at the caller's request. The reservation is
 * reused, never recreated, and a replay re-ensures the observe wake.
 */
export async function continueTurn(
  store: ConversationStore,
  scheduler: ObserveScheduler,
  turnID: string,
  key: string,
): Promise<Response> {
  const result = await scheduleCallerContinuation(store, { turnID, key, now: Date.now() })
  if (result.kind === "scheduled" || result.kind === "replayed") {
    const state = await store.get()
    try {
      await scheduler.schedule("turn:observe", result.nextAttemptAt, {
        sessionID: state.sessionID,
        reservationID: state.budgetReservation?.reservationID,
        reservationDate: state.budgetReservation?.date,
        reason: "caller-continuation",
      })
    } catch {
      return Response.json({ ok: false, error: "wake_failed" }, { status: 500 })
    }
    return Response.json(
      { ok: true, continuation: { turnID, attempt: result.attempt, nextAttemptAt: result.nextAttemptAt } },
      { status: result.kind === "scheduled" ? 202 : 200 },
    )
  }
  return Response.json({ ok: false, error: result.kind }, { status: result.kind === "foreign" ? 404 : 409 })
}
