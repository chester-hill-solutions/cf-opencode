import type { ConversationState } from "../conversation-state"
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
  calls: Call[]
}

export const brokerState = "repository-broker:v1"
type Reader = { get<T>(key: string): Promise<T | undefined> }
type Writer = Reader & { put(key: string, value: unknown): Promise<void> }
type Target = { turnID?: string; sessionID: string }

/** A host grant alone cannot revive an ended or replaced Work turn. */
export async function activeRepositorySession(storage: Reader, turnID: string) {
  const state = await storage.get<ConversationState>("state")
  if (!state?.sessionID || state.turnID !== turnID || state.phase !== "running") return
  return runningSession(state, turnID)
}

function runningSession(state: ConversationState, turnID: string) {
  const turn = state.turns?.find(item => item.id === turnID)
  if (!turn || turn.sessionID !== state.sessionID || turn.cancellation?.requested) return
  if (turn.state === "dispatched" || turn.state === "running") return state.sessionID
}

/** These keys share one Conversation DO. Only the matching Work turn may
 * defer its exact stop, and the broker is sealed in the intent transaction. */
export async function repositoryTurn(storage: Reader, target: Target) {
  if (!target.turnID) return
  const session = await storage.get<Session>(brokerState)
  if (session?.allocation?.turnID === target.turnID && session.sessionID === target.sessionID) return session
}

export async function sealRepositoryTurn(storage: Writer, target: Target) {
  const session = await repositoryTurn(storage, target)
  if (session && !session.stop) await storage.put(brokerState, { ...session, stop: "requested" } satisfies Session)
}

export function repositoryCallConfirmed(call: Call) {
  return ["settled", "reconciled", "declined"].includes(call.phase)
}

/** Ordinary turn closure cannot prove a co-located model hold settled.
 * Project pending until every exact reservation is accounted for, even
 * when an operator later reconciles an unknown amount. Never rewrite history. */
export async function withRepositorySettlement(storage: Reader, state: ConversationState) {
  if (!state.turns?.some(turn => turn.sessionID && turn.cancellation?.settled)) return state
  const session = await storage.get<Session>(brokerState)
  if (!session || session.calls.every(repositoryCallConfirmed)) return state
  const turns = state.turns.map(turn =>
    turn.id === session.allocation.turnID && turn.sessionID === session.sessionID && turn.cancellation?.settled
      ? { ...turn, cancellation: { ...turn.cancellation, settled: false } } : turn,
  )
  return { ...state, turns }
}
