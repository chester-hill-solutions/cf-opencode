import type { BudgetReservation, ConversationState } from "../conversation-state.js"
import { wasm } from "./runtime.js"
import { operations, type Fact } from "./wasm-state-holds.js"

interface Observation {
  state: ConversationState
  reservation: BudgetReservation | undefined
  target: { reservationID: string; date?: string; sessionID?: string; dispatched?: boolean }
  options: { queueID?: string }
}

// Compare live values only on request. In particular, queueID and phase can
// be read twice, and an absent date must compare equal to explicit undefined.
const observe: Record<Fact, (input: Observation) => boolean> = {
  3: ({ reservation }) => Boolean(reservation),
  4: ({ reservation, target }) => reservation?.reservationID === target.reservationID,
  5: ({ reservation, target }) => reservation?.date === target.date,
  6: ({ reservation }) => reservation?.dispatched === false,
  7: ({ reservation }) => reservation?.dispatched === true,
  8: ({ reservation }) => Boolean(reservation?.dispatched),
  9: ({ options }) => options.queueID !== undefined,
  10: ({ state, options }) => state.queue?.[0]?.id === options.queueID,
  11: ({ state, target }) => state.sessionID === target.sessionID,
  12: ({ state }) => (state.queue?.length ?? 0) > 0,
  13: ({ target }) => target.dispatched === false,
  14: ({ state }) => (state.phase ?? "idle") === "idle",
  15: ({ state }) => state.phase === "admitting",
}

export function reuseHold(state: ConversationState): state is ConversationState & { budgetReservation: BudgetReservation } {
  return wasm.state_hold_ensure(Boolean(state.budgetReservation)) === 2
}

export function holdDecision(
  action: keyof typeof operations,
  state: ConversationState,
  target: Observation["target"],
  options: Observation["options"] = {},
): { write?: BudgetReservation; result: boolean } {
  const input = { state, reservation: state.budgetReservation, target, options }
  const operation = operations[action]
  let step = wasm.state_hold_step(operation, 0, false)
  while (step !== 0 && step !== 1 && step !== 2) {
    step = wasm.state_hold_step(operation, step, observe[step](input))
  }
  return step === 1 ? { write: input.reservation, result: true } : { result: step === 2 }
}
