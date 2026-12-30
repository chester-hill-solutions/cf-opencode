import type { Conversation } from "../../src/conversation"
import { ConversationBudgetReservations, type ConversationBudgetReservationsOptions } from "../../src/conversation/budget-reservations"
import { TURN_DEADLINE_CLOCK_KEY as key } from "../../src/conversation/turn-deadline-clock"

export const reservations = (instance: Conversation) => Reflect.get(instance, "budgetReservations") as ConversationBudgetReservations

// Keep the initial runtime poll outside the owner replay window. The real scheduler
// still persists the same observation payload in the dispatch transaction.
export function deferredReservations(instance: Conversation) {
  const options = Reflect.get(reservations(instance), "options") as ConversationBudgetReservationsOptions
  return new ConversationBudgetReservations({
    ...options,
    jobs(storage) {
      const port = options.jobs(storage)
      return {
        ...port,
        observe: (at, payload) => port.observe(at + 60_000, payload),
      }
    },
  })
}

export function interrupted(instance: Conversation, fault: "rollback" | "lost-ack") {
  const options = Reflect.get(reservations(instance), "options") as ConversationBudgetReservationsOptions
  const original = options.storage
  let staged: unknown
  const storage: ConversationBudgetReservationsOptions["storage"] = {
    get: k => original.get(k), put: (k, v) => original.put(k, v), delete: k => original.delete(k),
    async transaction(run) {
      await original.transaction(async txn => {
        await run(txn)
        staged = await txn.get(key)
        if (fault === "rollback") throw new Error("synthetic rollback")
      })
      throw new Error("synthetic lost acknowledgement")
    },
  }
  const budget = new ConversationBudgetReservations({ ...options, storage })
  return { budget, storage, staged: () => staged }
}
