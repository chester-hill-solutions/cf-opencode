import type { ConversationState, QueuedMessage } from "../conversation-state.js"
import { hasInterruptionEvidence, isTerminalTurn, turnByID, type TurnRecord } from "../turns.js"
import { wasm } from "./runtime.js"
import { turnOperations, type TurnFact } from "./wasm-state-queue.js"

export function cancellationTarget(state: ConversationState, id: string) {
  const turn = turnByID(state, id)
  if (wasm.state_queue_cancel(0, turn?.state === "queued") !== 3) return
  if (wasm.state_queue_cancel(3, Boolean(turn?.queueID)) !== 4) return
  const index = (state.queue ?? []).findIndex(entry => entry.id === turn?.queueID && entry.turnID === id)
  if (wasm.state_queue_cancel(4, !(index < 0)) !== 5) return
  let action = wasm.state_queue_cancel(5, index === 0)
  if (action === 6) action = wasm.state_queue_cancel(action, state.phase === "admitting")
  if (action === 1) return { index, result: "removed" as const }
  if (action === 2) return { index, result: "removed_head" as const }
  return undefined
}

interface Observation { state: ConversationState; id: string; turn?: TurnRecord }
const facts: Record<TurnFact, (input: Observation) => boolean> = {
  2: ({ state, id }) => state.turnID === id,
  3: ({ turn }) => Boolean(turn),
  4: ({ turn }) => Boolean(turn && isTerminalTurn(turn.state)),
  5: ({ turn }) => Boolean(turn?.cancellation?.requested),
  6: ({ turn }) => Boolean(turn?.cancellation?.verified),
  7: ({ state, turn }) => Boolean(turn && hasInterruptionEvidence(state, turn)),
}

export function eligibleTurn(operation: keyof typeof turnOperations, state: ConversationState, id: string) {
  const input = { state, id, turn: turnByID(state, id) }
  let step: TurnFact | 0 | 1 = 2
  while (step !== 0 && step !== 1) step = wasm.state_queue_turn(turnOperations[operation], step, facts[step](input))
  return step === 1 ? input.turn : undefined
}

const outcomes = ["completed", "failed", "cancelled"] as const
export function settlement(cancellation: TurnRecord["cancellation"], failed: boolean) {
  const step = wasm.state_queue_settle(0, cancellation?.verified === true)
  if (step === 3 && wasm.state_queue_settle(step, Boolean(cancellation?.observedStop)) === 2) return outcomes[2]
  return outcomes[wasm.state_queue_settle(4, Boolean(failed))]
}

export function ownsHead(queue: QueuedMessage[], id: string): queue is [QueuedMessage, ...QueuedMessage[]] {
  return wasm.state_queue_head(2, queue[0]?.id === id) === 1
}

export function claimedHead(state: ConversationState, head: QueuedMessage | undefined, id: string): head is QueuedMessage {
  const step = wasm.state_queue_head(3, head?.id === id)
  return step === 4 && wasm.state_queue_head(step, state.phase === "admitting") === 1
}

export function idleAfterRemoval(state: ConversationState) {
  const step = wasm.state_queue_head(5, (state.queue?.length ?? 0) === 1)
  return step === 6 && wasm.state_queue_head(step, state.phase === "queued") === 1
}

export function failurePhase(state: ConversationState) {
  return wasm.state_queue_failure(Boolean(state.queue && state.queue.length > 1)) === 1 ? "queued" : "idle"
}

export function recordFailure(head: QueuedMessage): head is QueuedMessage & { turnID: string } {
  return wasm.state_queue_head(7, Boolean(head.turnID)) === 1
}

export function settleCancellation(cancellation: TurnRecord["cancellation"]) {
  if (!cancellation) return {}
  return wasm.state_queue_turn(turnOperations.settle, 5, Boolean(cancellation.requested)) === 1
    ? { cancellation: { ...cancellation, settled: true } }
    : {}
}
