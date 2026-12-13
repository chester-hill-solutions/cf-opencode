import type { ConversationState } from "./conversation-state"
import type { NativeCheckGrantRequest } from "./conversation/requests"
import type { TurnRecord } from "./turns"
import type { WorkOrder } from "./work-order"

/** Caller-facing lifecycle of one accepted request (R1-4a D1). */
export type TurnState =
  | "queued"
  | "accepted"
  | "dispatched"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown"

/** Ordinary requests can replay from acceptance until just before the seven-day boundary. */
export const TURN_KEY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

export const TERMINAL_TURN_STATES: readonly TurnState[] = ["completed", "failed", "cancelled"]

export function isTerminalTurn(state: TurnState): boolean {
  return TERMINAL_TURN_STATES.includes(state)
}

/** Content digest: the same key with different work is a conflict, not a replay. */
export async function turnDigest(input: {
  text: string; user?: string; delivery: string; model?: string; nativeCheckGrant?: NativeCheckGrantRequest; workOrder?: WorkOrder
}): Promise<string> {
  // Keep the existing digest shape for retained unstructured requests.
  const grant = typeof input.nativeCheckGrant === "string" ? input.nativeCheckGrant : input.nativeCheckGrant
    ? JSON.stringify({ scope: input.nativeCheckGrant.scope, paths: [...input.nativeCheckGrant.paths].sort() }) : undefined
  const order = input.workOrder
  const body = JSON.stringify([input.user ?? null, input.delivery, input.text,
    ...(input.model === undefined ? [] : [input.model]), ...(grant ? ["native-check-grant", grant] : []),
    ...(order ? ["work-order", [order.goal, order.context ?? null, order.constraints ?? null, order.acceptanceCriteria ?? null]] : [])])
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32)
}

/** Project older retry-limit receipts from committed state without touching in-flight writes. */
export function reconcileLostQueueTurn(state: ConversationState, turn: TurnRecord): TurnRecord {
  if (!unresolvedQueueTurn(turn, state.turnID)) return turn
  if (state.queue?.some(entry => entry.turnID === turn.id || entry.id === turn.queueID)) return turn
  return { ...turn, state: "failed", admissionFailure: "queue_entry_lost" }
}

function unresolvedQueueTurn(turn: TurnRecord, activeID: string | undefined): boolean {
  return turn.state === "queued" && Boolean(turn.queueID) && !turn.githubReview && turn.id !== activeID &&
    turn.startedAt === undefined && turn.reservationID === undefined
}
