import { repositoryCalls as policy } from "../blood/api-repository-broker-calls.js"
import type { OperatorReconciliationReceipt } from "../operator-reconciliation"
import type { ProviderProxyScope } from "../provider-egress"
import type { AgentRef } from "../tenancy"
import { agentSettingsName } from "../vault"
import { reserveModel, settleModel, type Charge, type ModelHold } from "./model"
import { callLimit, denied, type RepositoryHost } from "./repository-broker-authority"

export const brokerState = policy.state
const [reserving] = policy.dispatch
const [settling, settled] = policy.finish
const [, reconciled] = policy.reconcile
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

function transition(
  host: RepositoryHost, id: string, [from, phase]: [Call["phase"], Call["phase"]],
  patch?: Pick<Call, "hold" | "charge" | "receiptID">,
) {
  return update(host, session => {
    const last = session.calls.at(-1)
    if (last?.id !== id || last.phase !== from) throw denied()
    Object.assign(last, { phase, ...patch })
  })
}

// The exact request is admitted once. A timeout, duplicate or concurrent
// attempt cannot obtain another hold or put a second request on the wire.
export async function beginCall(host: RepositoryHost, digest: string, session: Session) {
  const id = crypto.randomUUID()
  await update(host, current => {
    if (!policy.checkGuards(policy.admit, {
      generation: () => !!current.generation,
      capacity: () => !(current.calls.length >= callLimit),
      live: () => !(current.scope.expiresAt <= Date.now()),
      history: () => !current.calls.some(call => !policy.checkGuards(policy.prior, {
        different: () => call.digest !== digest,
        settled: () => call.phase === settled,
      })),
    })) throw denied()
    current.calls.push({ id, digest, phase: reserving })
  })
  const hold = await reserveModel(host.env, session.actor, id)
  if (typeof hold === "number") return hold
  await transition(host, id, policy.dispatch, { hold })
  return hold
}

async function finish(host: RepositoryHost, actor: AgentRef, hold: ModelHold, charge?: Charge) {
  await settleModel(host.env, actor, hold, charge)
  await transition(host, hold.reservationID, policy.finish)
}

export async function settleCall(host: RepositoryHost, actor: AgentRef, hold: ModelHold, charge?: Charge) {
  await transition(host, hold.reservationID, policy.settle, { charge })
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
  if (!policy.checkGuards(policy.receipt, {
    cleared: () => current === null,
    identified: () => !!receipt?.receiptID,
    date: () => receipt?.originDate === date,
    reservation: () => receipt?.reservationID === reservationID,
    session: () => receipt?.sessionID === reservationID,
    conversation: () => receipt?.conversationID === conversationID,
  })) return
  return receipt?.receiptID
}

/** Trusted accounting recovery after the sender has stopped. No inference,
 * key access, reply reconstruction or new grant, even after cancellation. */
export async function recoverRepositoryCall(host: RepositoryHost) {
  const { actor, calls } = await readSession(host)
  const last = calls.at(-1)
  if (!last) return last
  const action = policy.recover({
    settled: () => last.phase === settled,
    reconciled: () => last.phase === reconciled,
    reserving: () => last.phase === reserving,
    held: () => !!last.hold,
    settling: () => last.phase === settling,
  })
  if (action === "return") return last
  if (action === "reserve") {
    // Re-obtain the same hold idempotently. Dispatch requires a successful
    // reserving -> uncertain CAS. Winning this transition precludes dispatch.
    const hold = await reserveModel(host.env, actor, last.id)
    if (typeof hold === "number") return last
    await transition(host, last.id, policy.release, { hold })
    await finish(host, actor, hold)
  } else if (action === "finish" || action === "verify") {
    const hold = last.hold
    if (!hold) throw denied()
    if (action === "finish") await finish(host, actor, hold, last.charge)
    else {
      const receiptID = await verifiedReceipt(host, actor, hold)
      if (receiptID) await transition(host, last.id, policy.reconcile, { receiptID })
    }
  }
  return (await readSession(host)).calls.at(-1)
}
