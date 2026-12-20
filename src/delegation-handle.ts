import type { ConversationState } from "./state"
import type { TurnRecord, TurnState } from "./turns"
import { turnAttention, turnProgress } from "./work-progress"
import type { WorkAttention } from "./work-progress"
import { delegationRecordMatchesTurn, type DelegationRecord } from "./delegation-ledger"

/**
 * One explicit safe handle projection shared by HTTP and MCP receipts/status.
 * Never includes host paths, R2 keys, reservation ids, digests, issuer key ids
 * or hidden transcript. Retention follows the existing turn and key windows.
 */

export interface DelegationHandle {
  schemaVersion: 1
  conversation: string
  turnID: string
  state: TurnState
  workspace: {
    requestedClass: DelegationRecord["envelope"]["workspace"]["class"]
    status: "not_provisioned" | "selected" | "bound"
    reference: string | null
  }
  lifecycle: { progress: string; terminal: boolean }
  blocker: string | null
  attention: WorkAttention | null
  retention: {
    basis: "existing_turn_retention"
    turnCount: number
    turnWindowMs: number
    keyWindowMs: number
    expiresAt: string
    keyWindowExpiresAt: string
    permanent: false
  }
  delegation: {
    schemaVersion: 1
    delegationID: string
    issuedAt: string
    policyRevision: { schemaVersion: 1; id: string }
    direction: "issuer_to_recipient"
    authorization: "api_key"
    executor: "turn_session" | "unobserved"
  }
  nextAction: {
    action: "status" | "questions" | "read"
    mcpTool: "status" | "questions" | "read"
    path: string
  }
}

const TERMINAL: readonly TurnState[] = ["completed", "failed", "cancelled"]

function workspaceHandle(record: DelegationRecord, state: ConversationState | undefined) {
  const binding = state?.workspaceRepository
  const reference = typeof binding?.bindingID === "string" && binding.bindingID ? binding.bindingID : null
  return {
    requestedClass: record.envelope.workspace.class,
    status: reference ? (binding?.status === "bound" ? "bound" as const : "selected" as const) : "not_provisioned" as const,
    reference,
  }
}

function blockerFor(turn: TurnRecord, attention: WorkAttention | null): string | null {
  if (attention === "approval") return "pending_interaction"
  if (attention) return attention
  if (turn.state === "unknown") return "outcome_unknown"
  if (turn.blocked) return "quota"
  return null
}

function followUp(record: DelegationRecord, turn: TurnRecord, attention: WorkAttention | null) {
  const conversation = encodeURIComponent(record.conversation)
  const turnPath = `/api/conversations/${conversation}/turns/${encodeURIComponent(turn.id)}`
  if (TERMINAL.includes(turn.state)) {
    return { action: "read" as const, mcpTool: "read" as const, path: turnPath + "/reply" }
  }
  if (attention === "approval") {
    return { action: "questions" as const, mcpTool: "questions" as const, path: `/api/conversations/${conversation}/questions` }
  }
  return { action: "status" as const, mcpTool: "status" as const, path: turnPath }
}

export function projectDelegationHandle(input: {
  record: DelegationRecord
  turn: TurnRecord
  state?: ConversationState
  attention?: WorkAttention | null
}): DelegationHandle | undefined {
  const { record, turn, state } = input
  if (!delegationRecordMatchesTurn(record, turn)) return undefined
  const attention = input.attention !== undefined ? input.attention : state ? turnAttention(state, turn) : null
  const progress = state ? turnProgress(state, turn) : { turnID: turn.id, kind: turn.state, observedAt: turn.finishedAt ?? null }
  return {
    schemaVersion: 1,
    conversation: record.conversation,
    turnID: turn.id,
    state: turn.state,
    workspace: workspaceHandle(record, state),
    lifecycle: { progress: progress.kind, terminal: TERMINAL.includes(turn.state) },
    blocker: blockerFor(turn, attention),
    attention,
    retention: {
      basis: "existing_turn_retention",
      turnCount: record.retention.turnCount,
      turnWindowMs: record.retention.turnWindowMs,
      keyWindowMs: record.retention.keyWindowMs,
      expiresAt: new Date(record.expiresAt).toISOString(),
      keyWindowExpiresAt: new Date(record.issuedAt + record.retention.keyWindowMs).toISOString(),
      permanent: false,
    },
    delegation: {
      schemaVersion: 1,
      delegationID: record.delegationID,
      issuedAt: new Date(record.issuedAt).toISOString(),
      policyRevision: record.policyRevision,
      direction: "issuer_to_recipient",
      authorization: record.authority.actorKind,
      executor: turn.sessionID && state?.turnID === turn.id && state.sessionID === turn.sessionID ? "turn_session" : "unobserved",
    },
    nextAction: followUp(record, turn, attention),
  }
}

/** Explicit public delegation summary; issuer key id stays inside the DO record. */
export function publicDelegationSummary(record: DelegationRecord) {
  return {
    schemaVersion: 1 as const,
    delegationID: record.delegationID,
    version: record.envelope.version,
    issuedAt: new Date(record.issuedAt).toISOString(),
    policyRevision: record.policyRevision,
    authority: record.authority,
  }
}
