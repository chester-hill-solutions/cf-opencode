import type { ConversationState } from "../src/state"

function sameActiveOwner(current: ConversationState, observed: ConversationState): boolean {
  return current.phase === observed.phase && (current.phase === "running" || current.phase === "settling") &&
    current.turnID === observed.turnID && current.sessionID === observed.sessionID &&
    current.budgetReservation?.reservationID === observed.budgetReservation?.reservationID &&
    current.budgetReservation?.dispatched === true
}

/** Shared local fence for verified native starts and terminal turn settlement. */
export function createStandaloneNativeLifecycle(input: {
  store: { get(): Promise<ConversationState> }
  pendingNativeJob?(owner: { turnID: string; sessionID: string; operationID: string }): Promise<boolean>
}) {
  let tail: Promise<unknown> = Promise.resolve()
  const withFence = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task)
    tail = run.then(() => undefined, () => undefined)
    return run
  }

  async function terminalFence(state: ConversationState, continueTerminal: () => Promise<boolean>): Promise<boolean> {
    return withFence(async () => {
      const current = await input.store.get()
      if (!sameActiveOwner(current, state) || !current.turnID || !current.sessionID || !current.budgetReservation?.reservationID) return false
      if (input.pendingNativeJob && await input.pendingNativeJob({ turnID: current.turnID, sessionID: current.sessionID,
        operationID: current.budgetReservation.reservationID })) return false
      // Keep this fence over delivery and durable settlement, but never over a SQL transaction.
      return continueTerminal()
    })
  }

  return { withFence, terminalFence }
}

export type StandaloneNativeLifecycle = ReturnType<typeof createStandaloneNativeLifecycle>
