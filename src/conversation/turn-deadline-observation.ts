import type { ConversationStore } from "../state"
import { projectTurnObservation, type PersistedTurnTimeout, type TurnObservation } from "../turn-observation"
import type { ConversationTransactionStorage } from "./mutation"
import { loadTurnDeadlineContext } from "./turn-deadline-clock"

/** Read the private durable clock only to project its public, non-enforcing preview. */
export async function projectStoredTurnObservation(
  store: Pick<ConversationStore, "get">,
  storage: ConversationTransactionStorage,
  now: number,
): Promise<TurnObservation> {
  const [state, timeout] = await Promise.all([
    store.get(), storage.get<PersistedTurnTimeout>("turnTimeout"),
  ])
  const context = await loadTurnDeadlineContext(storage, state, now).catch(() => undefined)
  return projectTurnObservation(state, now, timeout, context)
}
