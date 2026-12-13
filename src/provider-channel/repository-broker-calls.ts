import type { OperatorReconciliationReceipt } from "../operator-reconciliation"
import type { ProviderProxyScope } from "../provider-egress"
import type { ReservationRetirement } from "../settings-reservations"
import type { AgentRef } from "../tenancy"
import { agentSettingsName } from "../vault"
import { modelReservation, modelReservationUSD, reserveModel, settleModel, type Charge, type ModelHold } from "./model"
import { callLimit, denied, envelopeUSD, type RepositoryHost } from "./repository-broker-authority"
import { brokerState } from "./repository-turn"

export { brokerState }
export type Call = {
  id: string
  digest: string
  phase: "reserving" | "cancelling" | "uncertain" | "settling" | "settled" | "reconciled" | "declined"
  hold?: ModelHold
  charge?: Charge
  receiptID?: string
}
type Stop = "requested" | "budget" | "recovery" | "unknown" | "refused"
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

/** Sealing a slot never clears accounting or grants a replacement call.
 * Responses already on the wire must still settle, even after a stop. */
export function stopRepositoryBroker(host: RepositoryHost, reason: Stop = "requested") {
  return update(host, session => { session.stop ??= reason })
}

function transition(host: RepositoryHost, id: string, from: Call["phase"], patch: Partial<Call>) {
  return update(host, session => {
    const last = session.calls.at(-1)
    if (last?.id !== id || last.phase !== from) throw denied()
    Object.assign(last, patch)
    if (patch.phase === "declined") session.stop ??= "budget"
  })
}

// The exact request is admitted once. A timeout, duplicate or concurrent
// attempt cannot obtain another hold or put a second request on the wire.
export async function beginCall(host: RepositoryHost, digest: string, session: Session) {
  const id = crypto.randomUUID()
  await update(host, current => {
    if (!current.generation || current.stop || current.scope.expiresAt <= Date.now()) throw denied()
    if (current.fingerprint !== session.fingerprint || current.allocation?.envelopeUSD !== envelopeUSD) throw denied()
    if (current.calls.length >= callLimit) throw denied()
    if (current.calls.some(call => call.digest === digest || call.phase !== "settled")) throw denied()
    current.calls.push({ id, digest, phase: "reserving" })
  })
  const hold = await reserveModel(host.env, session.actor, id)
  if (typeof hold === "number") {
    // Only an explicit budget refusal proves no reservation was made.
    if (hold === 429) await transition(host, id, "reserving", { phase: "declined" })
    return hold
  }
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

async function reservation(host: RepositoryHost, actor: AgentRef, hold: ModelHold) {
  const { conversationID, reservationID } = hold
  const query = new URLSearchParams({ conversationID, reservationID, sessionID: reservationID })
  const service = host.env.SETTINGS.getByName(agentSettingsName(actor))
  const response = await service.fetch("https://settings/usage/reconciliation?" + query)
  if (!response.ok) throw denied()
  return response.json<{
    existingReceipt: OperatorReconciliationReceipt | null; hold: (ModelHold & { costUSD: number }) | null
    blockers: string[]
  }>()
}

export async function requireHold(host: RepositoryHost, actor: AgentRef, hold: ModelHold) {
  const { hold: active, blockers, existingReceipt } = await reservation(host, actor, hold)
  if (!active || existingReceipt !== null || blockers.length) throw denied()
  if (active.reservationID !== hold.reservationID || active.conversationID !== hold.conversationID ||
    active.date !== hold.date || active.costUSD !== modelReservationUSD) throw denied()
}

// An unconfirmed dispatch is never cleared on a timer. Only central evidence
// from the existing operator reconciliation flow can retire that exact hold.
async function verifiedReceipt(host: RepositoryHost, actor: AgentRef, hold: ModelHold) {
  const { reservationID, conversationID, date } = hold
  const { existingReceipt: receipt, hold: current } = await reservation(host, actor, hold)
  if (current !== null || !receipt?.receiptID || receipt.originDate !== date) return
  if (receipt.reservationID !== reservationID || receipt.sessionID !== reservationID || receipt.conversationID !== conversationID) return
  return reconciliation(receipt)
}

function reconciliation(receipt: OperatorReconciliationReceipt) {
  const { receiptID, input, output, actualCostUSD: costUSD } = receipt
  if (receipt.kind === "acknowledged_unknown") return { receiptID }
  if (receipt.kind !== "observed_actual" || input === null || output === null || costUSD === null) return
  return { receiptID, charge: { input, output, costUSD } }
}

// A crash may have happened either side of Settings admitting a hold.
// Retire its exact ID even if no hold exists. A delayed reserve will then
// fail and recovery never needs to acquire another reservation.
async function cancelPending(host: RepositoryHost, actor: AgentRef, call: Call) {
  if (call.phase === "reserving") await transition(host, call.id, "reserving", { phase: "cancelling" })
  const owner = modelReservation(call.id)
  const service = host.env.SETTINGS.getByName(agentSettingsName(actor))
  const preview = await service.fetch("https://settings/usage/cutover?" + new URLSearchParams(owner))
  if (!preview.ok) throw denied()
  const { snapshotID } = await preview.json<{ snapshotID: string }>()
  const response = await service.fetch("https://settings/usage/cancel", {
    method: "POST", body: JSON.stringify({ ...owner, expectedSnapshotID: snapshotID }),
  })
  if (!response.ok) throw denied()
  const { retirement } = await response.json<{ retirement: ReservationRetirement }>()
  if (retirement.reason !== "cancelled_before_dispatch" || retirement.reservationID !== call.id ||
    retirement.conversationID !== owner.conversationID) throw denied()
  await transition(host, call.id, "cancelling", { phase: "settled" })
}

/** Trusted accounting recovery after the sender has stopped. No inference,
 * key access, reply reconstruction or new grant, even after cancellation. */
export async function recoverRepositoryCall(host: RepositoryHost) {
  await stopRepositoryBroker(host, "recovery")
  const { actor, calls } = await readSession(host)
  const last = calls.at(-1)
  if (!last || ["settled", "reconciled", "declined"].includes(last.phase)) return last
  if (last.phase === "reserving" || last.phase === "cancelling") {
    await cancelPending(host, actor, last)
  } else if (last.hold && last.phase === "settling") {
    await finish(host, actor, last.hold, last.charge)
  } else if (last.hold) {
    const verified = await verifiedReceipt(host, actor, last.hold)
    if (verified) await transition(host, last.id, "uncertain", { phase: "reconciled", ...verified })
  }
  return (await readSession(host)).calls.at(-1)
}
