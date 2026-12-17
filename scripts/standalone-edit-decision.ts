import { createHash } from "node:crypto"
import { isEmbeddedSessionOwnerMetadata, SESSION_OWNER_KEY } from "../src/conversation/session-owner"
import type { ConversationState } from "../src/conversation-state"
import { WRITER_UUID } from "../runtime/stow/workspace.mjs"
import type { StandaloneConversationStorage, StandaloneConversationTransaction } from "./standalone-conversation-storage"
import type { StandaloneToolCall } from "./standalone-session-routes"
import type { StandaloneLedgerTransaction } from "./standalone-workspace-ledger"

export type EditDecisionRequest = { call: StandaloneToolCall } & (
  | { action: "pin" }
  | { action: "inspect" | "discard"; candidateRevision: string }
)

interface DecisionHost {
  conversation: Pick<StandaloneConversationStorage, "transaction">
  receipts: { transaction<T>(read: (tx: Pick<StandaloneLedgerTransaction, "get">) => Promise<T>): Promise<T> }
  activeToolOwner(call: StandaloneToolCall): Promise<{ sessionID: string; operationID: string; turnID: string } | undefined>
  current(): boolean
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function activeTurn(state: ConversationState, sessionID: string) {
  const hold = state.budgetReservation
  const turn = state.turns?.find(row => row.id === state.turnID)
  if (!hold?.dispatched || !hold.reservationID || !hold.date || !turn || turn.sessionID !== sessionID ||
    turn.reservationID !== hold.reservationID) throw new Error("Inactive reservation")
  return { turn, hold }
}

async function liveState(tx: StandaloneConversationTransaction, sessionID: string) {
  if (!isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await tx.get(SESSION_OWNER_KEY)) || await tx.get("lifecycleJobsSealed")) {
    throw new Error("Inactive conversation")
  }
  const state = await tx.get<ConversationState>("state")
  if (!state || state.lifecycleJobsSealed || state.sessionID !== sessionID || !state.turnID ||
    (state.phase !== "admitting" && state.phase !== "running")) throw new Error("Inactive session")
  return state
}

async function liveOwner(tx: StandaloneConversationTransaction, sessionID: string) {
  const state = await liveState(tx, sessionID)
  const { turn, hold } = activeTurn(state, sessionID)
  if (turn.cancellation?.requested || !["dispatched", "running"].includes(turn.state)) throw new Error("Inactive turn")
  const generation = digest([await tx.get("conversationJobEpoch"), sessionID, hold.reservationID, hold.date,
    state.turnBaseline, state.workspaceRepository?.bindingID, turn.id, turn.acceptedAt, turn.digest, turn.runtimeGeneration, turn.revision])
  return { operationID: hold.reservationID, turnID: turn.id, generation }
}

// The existing scoped plugin persists its host-supplied editTurnID on the original
// intent. Use a generation-bound identity, not a transferable operation ID.
function turnFence(generation: string, messageID: string, callID: string) {
  return "standalone-v1:" + digest([generation, messageID, callID])
}

interface Conflict {
  status: "conflict"
  candidateRevision: string
  parentRevision: string
  headRevision: string
}

type Receipt = StandaloneToolCall & {
  schemaVersion: number; operationID: string; turnID?: string; candidateID: string
  expectedRevision: string; inputDigest: string; result?: Conflict; discarded?: boolean
}

function boundIntent(row: Receipt | undefined, key: string, operationID: string, sessionID: string): row is Receipt {
  return !!row && row.schemaVersion === 1 && row.operationID === operationID && row.sessionID === sessionID &&
    typeof row.messageID === "string" && typeof row.callID === "string" &&
    key === "workspace-tool:v1:" + digest([operationID, sessionID, row.messageID, row.callID]) &&
    /^[0-9a-f]{64}$/.test(row.inputDigest) && row.discarded === undefined
}

function confirmedConflict(row: Receipt, candidate: string) {
  const result = row.result
  if (row.candidateID !== candidate || result?.status !== "conflict" || result.candidateRevision !== candidate ||
    Object.keys(result).sort().join(",") !== "candidateRevision,headRevision,parentRevision,status" ||
    result.parentRevision !== row.expectedRevision || !WRITER_UUID.test(result.parentRevision) || !WRITER_UUID.test(result.headRevision) ||
    new Set([candidate, result.parentRevision, result.headRevision]).size !== 3) throw new Error("Expected confirmed conflict")
  return { candidateRevision: candidate, parentRevision: result.parentRevision, headRevision: result.headRevision }
}

async function readConflict(ledger: DecisionHost["receipts"], owner: Awaited<ReturnType<typeof liveOwner>>,
  sessionID: string, candidate: string) {
  const { operationID } = owner
  return ledger.transaction(async tx => {
    const key = await tx.get<string>("workspace-edit-handle:v1:" + JSON.stringify([operationID, sessionID, candidate]))
    if (!key || !/^workspace-tool:v1:[0-9a-f]{64}$/.test(key)) throw new Error("Missing candidate handle")
    const row = await tx.get<Receipt>(key)
    if (!boundIntent(row, key, operationID, sessionID)) throw new Error("Unbound candidate")
    const result = confirmedConflict(row, candidate)
    return {
      result, identity: digest([key, row]), pinned: row.turnID === turnFence(owner.generation, row.messageID, row.callID),
    }
  })
}

/** No peer call or receipt-ledger operation runs inside the decision transaction. */
export async function standaloneEditDecision(host: DecisionHost, request: EditDecisionRequest) {
  const { call, action } = request
  const initial = await host.conversation.transaction(tx => liveOwner(tx, call.sessionID))
  const owner = await host.activeToolOwner(call)
  if (!owner || owner.sessionID !== call.sessionID || owner.operationID !== initial.operationID ||
    owner.turnID !== initial.turnID) throw new Error("Unverified tool owner")
  const receipt = request.action === "pin" ? undefined
    : await readConflict(host.receipts, initial, call.sessionID, request.candidateRevision)
  return host.conversation.transaction(async tx => {
    const live = await liveOwner(tx, call.sessionID)
    if (!host.current() || live.generation !== initial.generation) throw new Error("Edit owner changed")
    if (!receipt) return { operationID: live.operationID, fence: turnFence(live.generation, call.messageID, call.callID) }
    return disposition(tx, receipt, action === "discard", host.current)
  }, host.current)
}

async function disposition(tx: StandaloneConversationTransaction, receipt: Awaited<ReturnType<typeof readConflict>>,
  discard: boolean, current: () => boolean) {
  const { result, identity, pinned } = receipt
  const key = "workspace-discard:v1:" + result.candidateRevision
  const previous = await tx.get(key)
  if (previous !== undefined && previous !== identity) throw new Error("Conflict identity changed")
  if (!current()) throw new Error("Host retired")
  if (discard) {
    if (!pinned) throw new Error("Original edit owner changed")
    if (previous === undefined) await tx.put(key, identity)
  }
  return { ...result, status: previous !== undefined || discard ? "discarded" : "conflict" }
}
