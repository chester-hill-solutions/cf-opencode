import { repositoryCallConfirmed } from "./repository-turn"
import { exceedsObjectiveBudget } from "../objective-authority"
import { modelReservationUSD } from "./model"
import { callLimit, denied, type RepositoryHost } from "./repository-broker-authority"
import { readSession, type Call } from "./repository-broker-calls"

function item(call: Call) {
  const { id, phase, receiptID, charge } = call
  // An interrupted reservation may have reached Settings, but cannot have
  // reached inference. Closing an unknown charge still leaves its cost unknown.
  const knownZero = phase !== "uncertain" && phase !== "reconciled"
  const costUSD = charge?.costUSD ?? (knownZero ? 0 : null)
  return {
    reservationID: id, phase, costUSD, receiptID, input: charge?.input ?? null, output: charge?.output ?? null,
    ledgerConfirmed: repositoryCallConfirmed(call),
  }
}

/** Trusted host inspection of one durable slot. No credentials, prompt, tool
 * data or authority to continue. The Settings ledger owns actual settlement. */
export async function repositorySpend(host: RepositoryHost) {
  const { allocation, calls, stop, scope } = await readSession(host)
  if (!allocation) throw denied()
  const attempts = calls.map(item)
  const knownUSD = attempts.reduce((sum, attempt) => sum + (attempt.costUSD ?? 0), 0)
  const unconfirmed = attempts.filter(attempt => !attempt.ledgerConfirmed)
  const costUSD = attempts.some(attempt => attempt.costUSD === null) ? null : knownUSD
  return {
    ...allocation, attempts, knownUSD, costUSD,
    stop: stop ?? (calls.length >= callLimit ? "call_limit" : Date.now() >= scope.expiresAt ? "expired" : null),
    ledgerConfirmed: !unconfirmed.length, unconfirmedReservationUSD: modelReservationUSD * unconfirmed.length,
    overEnvelope: exceedsObjectiveBudget(knownUSD, allocation.envelopeUSD) ? true : costUSD === null ? null : false,
  }
}
