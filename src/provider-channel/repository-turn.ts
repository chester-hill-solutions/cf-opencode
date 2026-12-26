import type { ConversationState } from "../conversation-state"
import { isTerminalTurn, type TurnRecord } from "../turns"
import { sameWorkspaceRepositorySelection, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import type { AgentRef } from "../tenancy"
import type { ProviderProxyScope } from "../provider-egress"
import type { Charge, ModelHold } from "./types"

export type Call = {
  id: string
  digest: string
  phase: "reserving" | "cancelling" | "uncertain" | "settling" | "settled" | "reconciled" | "declined"
  hold?: ModelHold
  charge?: Charge
  receiptID?: string
}
export type Stop = "requested" | "budget" | "recovery" | "unknown" | "refused"
export type Session = {
  sessionID: string
  allocation: { objectiveID: string; turnID: string; slot: string; envelopeUSD: number }
  stop?: Stop
  scope: ProviderProxyScope
  image: string
  fingerprint: string
  actor: AgentRef
  revision: number
  generation?: string
  effectFence?: { generation: string; callID: string }
  calls: Call[]
}

export const brokerState = "repository-broker:v1"
type Reader = { get<T>(key: string): Promise<T | undefined> }
type Writer = Reader & { put(key: string, value: unknown): Promise<void> }
type TransactionalWriter = { transaction<T>(task: (txn: Writer) => Promise<T>): Promise<T> }
type Target = { turnID?: string; sessionID: string }

/** A host grant alone cannot revive an ended or replaced Work turn. */
export async function activeRepositorySession(storage: Reader, turnID: string, receipt: WorkspaceRepositoryReceipt) {
  const state = await storage.get<ConversationState>("state")
  if (!state?.sessionID || state.turnID !== turnID || state.phase !== "running") return
  const binding = state.workspaceRepository
  if (binding?.status !== "bound" || binding.bindingID !== receipt.bindingID || binding.baseCommit !== receipt.baseCommit) return
  if (!sameWorkspaceRepositorySelection(binding, receipt)) return
  return runningSession(state, turnID)
}

function runningSession(state: ConversationState, turnID: string) {
  const turn = state.turns?.find(item => item.id === turnID)
  if (!turn || turn.sessionID !== state.sessionID || turn.cancellation?.requested) return
  if (turn.state === "dispatched" || turn.state === "running") return state.sessionID
  return undefined
}

/** These keys share one Conversation DO. Only the matching Work turn may
 * defer its exact stop, and the broker is sealed in the intent transaction. */
export async function repositoryTurn(storage: Reader, target: Target) {
  if (!target.turnID) return
  const session = await storage.get<Session>(brokerState)
  if (session?.allocation?.turnID === target.turnID && session.sessionID === target.sessionID) return session
  return undefined
}

export async function sealRepositoryTurn(storage: Writer, target: Target) {
  const session = await repositoryTurn(storage, target)
  if (session && !session.stop) await storage.put(brokerState, { ...session, stop: "requested" } satisfies Session)
}

function unclaimed(session: Session, callID: string) {
  const last = session.calls.at(-1)
  return last?.id === callID && last.phase === "uncertain" && last.hold?.reservationID === callID &&
    session.effectFence?.callID !== callID
}

/** Linearize the provider effect boundary with the durable turn stop. A claim
 * committed first is already dispatched; a stop committed first denies it.
 * The claim also binds the exact runtime generation and one uncertain call. */
export async function claimRepositoryEffect(
  storage: TransactionalWriter,
  target: { turnID: string; sessionID: string; generation: string; callID: string },
): Promise<boolean> {
  return storage.transaction(async txn => {
    const [state, session] = await Promise.all([
      txn.get<ConversationState>("state"), repositoryTurn(txn, target),
    ])
    if (state?.turnID !== target.turnID || state.phase !== "running" ||
      runningSession(state, target.turnID) !== target.sessionID) return false
    if (!session || session.stop || session.generation !== target.generation || session.scope.expiresAt <= Date.now()) return false
    if (!unclaimed(session, target.callID)) return false
    await txn.put(brokerState, { ...session, effectFence: { generation: target.generation, callID: target.callID } } satisfies Session)
    return true
  })
}

export function repositoryCallConfirmed(call: Call) {
  return ["settled", "reconciled", "declined"].includes(call.phase)
}

/** A closed Work reservation alone cannot prove a private model charge.
 * Report operator retirement separately from knowledge of the amount.
 * This is a read projection, never a rewrite of the Work record. */
export async function withRepositorySettlement(storage: Reader, state: ConversationState): Promise<ConversationState> {
  if (!state.workspaceRepository || !state.turns?.some(turn => isTerminalTurn(turn.state))) return state
  const session = await storage.get<Session>(brokerState)
  if (!session) return state
  const settled = session.calls.every(repositoryCallConfirmed)
  if (settled && !session.calls.some(call => call.phase === "reconciled" && !call.charge)) return state
  return { ...state, turns: state.turns.map(turn => projectCharge(turn, session, settled)) }
}

function projectCharge(turn: TurnRecord, session: Session, settled: boolean): TurnRecord {
  if (turn.id !== session.allocation?.turnID || turn.sessionID !== session.sessionID) return turn
  const cancellation = turn.cancellation?.settled ? { ...turn.cancellation, settled } : turn.cancellation
  return { ...turn, repositoryUsageUnknown: true, cancellation }
}
