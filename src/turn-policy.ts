import type { ConversationState } from "./conversation-state"
import type { NativeCheckGrantRequest } from "./conversation/requests"
import type { TurnRecord } from "./turns"
import type { WorkOrder } from "./work-order"
import type { DelegationEnvelope } from "./delegation"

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
function grantDigestValue(grant: NativeCheckGrantRequest | undefined): unknown[] {
  if (typeof grant === "string") return ["native-check-grant", grant]
  if (!grant) return []
  const value = JSON.stringify({ scope: grant.scope, paths: [...grant.paths].sort() })
  return ["native-check-grant", value]
}

function orderDigestValue(order: WorkOrder | undefined): unknown[] {
  return order ? ["work-order", [order.goal, order.context ?? null, order.constraints ?? null, order.acceptanceCriteria ?? null]] : []
}

function delegationDigestValue(delegation: DelegationEnvelope | undefined): unknown[] {
  if (!delegation) return []
  return ["delegation-v1", [
    delegation.version, delegation.goal,
    delegation.context.map(item => [item.kind, item.label ?? null, item.reference ?? null, item.content]),
    delegation.constraints, delegation.acceptanceCriteria, delegation.workspace.class,
    delegation.policy.actionGrants, delegation.policy.budget.authority,
    delegation.policy.retention.authority, delegation.policy.publishing.authority,
  ]]
}

export async function turnDigest(input: {
  text: string; user?: string; delivery: string; model?: string; nativeCheckGrant?: NativeCheckGrantRequest; workOrder?: WorkOrder; delegation?: DelegationEnvelope
}): Promise<string> {
  // Keep the existing digest shape for retained unstructured requests.
  const parts: unknown[] = [input.user ?? null, input.delivery, input.text]
  if (input.model !== undefined) parts.push(input.model)
  parts.push(...grantDigestValue(input.nativeCheckGrant), ...orderDigestValue(input.workOrder), ...delegationDigestValue(input.delegation))
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts)))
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
