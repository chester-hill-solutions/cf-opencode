import type { OperatorReconciliationReceipt } from "../operator-reconciliation"
import type { ProviderProxyScope } from "../provider-egress"
import type { AgentRef } from "../tenancy"
import { agentSettingsName } from "../vault"
import { reserveModel, settleModel, type Charge, type ModelHold } from "./model"
import { callLimit, denied, type RepositoryHost } from "./repository-broker-authority"

export const brokerState = "repository-broker:v1"
type Call = {
  id: string
  digest: string
  phase: "reserving" | "uncertain" | "settling" | "settled" | "reconciled"
  hold?: ModelHold
  charge?: Charge
  receiptID?: string
}
export type Session = {
  scope: ProviderProxyScope
  image: string
  fingerprint: string
  actor: AgentRef
  revision: number
  generation?: string
  calls: Call[]
}

export async function readSession({ storage }: RepositoryHost) {
  const saved = await storage.get<Session>(brokerState)
  if (!saved) throw denied()
  return saved
}

export function update({ storage }: RepositoryHost, modify: (session: Session) => void) {
  return storage.transaction(async txn => {
    const session = await txn.get<Session>(brokerState)
    if (!session) throw denied()
    modify(session)
    await txn.put(brokerState, session)
  })
}

function transition(host: RepositoryHost, id: string, from: Call["phase"], patch: Partial<Call>) {
  return update(host, session => {
    const last = session.calls.at(-1)
    if (last?.id !== id || last.phase !== from) throw denied()
    Object.assign(last, patch)
  })
}

// The exact request is admitted once. A timeout, duplicate or concurrent
// attempt cannot obtain another hold or put a second request on the wire.
export async function beginCall(host: RepositoryHost, digest: string, session: Session) {
  const id = crypto.randomUUID()
  await update(host, current => {
    if (!current.generation || current.calls.length >= callLimit || current.scope.expiresAt <= Date.now()) throw denied()
    if (current.calls.some(call => call.digest === digest || call.phase !== "settled")) throw denied()
    current.calls.push({ id, digest, phase: "reserving" })
  })
  const hold = await reserveModel(host.env, session.actor, id)
  if (typeof hold === "number") return hold
  await transition(host, id, "reserving", { phase: "uncertain", hold })
  return hold
}

async function finish(host: RepositoryHost, actor: AgentRef, hold: ModelHold, charge?: Charge) {
  await settleModel(host.env, actor, hold, charge)
  await transition(host, hold.reservationID, "settling", { phase: "settled" })
}

export async function settleCall(host: RepositoryHost, actor: AgentRef, hold: ModelHold, charge?: Charge) {
  await transition(host, hold.reservationID, "uncertain", { phase: "settling", charge })
  await finish(host, actor, hold, charge)
}

// An unconfirmed dispatch is never cleared on a timer. Only central evidence
// from the existing operator reconciliation flow can retire that exact hold.
async function verifiedReceipt(host: RepositoryHost, actor: AgentRef, hold: ModelHold) {
  const { conversationID, reservationID, date } = hold
  const query = new URLSearchParams({ conversationID, reservationID, sessionID: reservationID })
  const service = host.env.SETTINGS.getByName(agentSettingsName(actor))
  const response = await service.fetch("https://settings/usage/reconciliation?" + query)
  if (!response.ok) throw denied()
  const { existingReceipt: receipt, hold: current } = await response.json<{
    existingReceipt?: OperatorReconciliationReceipt; hold: unknown
  }>()
  if (current !== null || !receipt?.receiptID || receipt.originDate !== date) return
  if (receipt.reservationID !== reservationID || receipt.sessionID !== reservationID || receipt.conversationID !== conversationID) return
  return receipt.receiptID
}

/** Trusted accounting recovery after the sender has stopped. No inference,
 * key access, reply reconstruction or new grant, even after cancellation. */
export async function recoverRepositoryCall(host: RepositoryHost) {
  const { actor, calls } = await readSession(host)
  const last = calls.at(-1)
  if (!last || last.phase === "settled" || last.phase === "reconciled") return last
  if (last.phase === "reserving") {
    // Re-obtain the same hold idempotently. Dispatch requires a successful
    // reserving -> uncertain CAS. Winning this transition precludes dispatch.
    const hold = await reserveModel(host.env, actor, last.id)
    if (typeof hold === "number") return last
    await transition(host, last.id, "reserving", { phase: "settling", hold })
    await finish(host, actor, hold)
  } else if (last.hold && last.phase === "settling") {
    await finish(host, actor, last.hold, last.charge)
  } else if (last.hold) {
    const receiptID = await verifiedReceipt(host, actor, last.hold)
    if (receiptID) await transition(host, last.id, "uncertain", { phase: "reconciled", receiptID })
  }
  return (await readSession(host)).calls.at(-1)
}
