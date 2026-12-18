import { createHash } from "node:crypto"
import { z } from "zod"
import type { Env } from "../env"
import { repositoryCallLimit, repositoryEnvelopeUSD } from "../objective-repository"
import { operatorOwnerKey, operatorReceiptKey } from "../operator-reconciliation"
import { reservationRetirementKey } from "../settings-reservations"
import { agentKeyPrefix, type AgentRef } from "../tenancy"
import { agentSettingsName, settingsAgent } from "../vault"
import { modelReservation, modelReservationUSD } from "./model"
import { channelChargeBoundUSD, channelModelRef, channelPriceVersion } from "./pricing"
import { holdPricingCoversCost, validHoldPricing } from "../spend-catalog"
import type { Session } from "./repository-turn"

export const resultLedgerPath = "/repository-result-ledger"
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const invalid = () => new Error("Repository accounting unavailable")

// A random broker capability is already unique to this boot. Bind every new
// reservation to that session and its approved grant before taking a hold.
// Older UUID reservations remain recoverable but cannot prove a bound result.
function sessionPrefix(session: Session) {
  const { actor, scope, allocation } = session
  return hash(["repository-ledger-v1", actor.tenantID, actor.agentID, session.fingerprint,
    allocation.objectiveID, allocation.turnID, allocation.slot, allocation.envelopeUSD,
    session.sessionID, session.generation, session.image, session.revision,
    scope.conversationID, scope.tokenSHA256, scope.model, scope.expiresAt])
}

const callID = (prefix: string, ordinal: number, digest: string) => prefix + hash([prefix, ordinal, digest])

export function repositoryReservationID(session: Session, digest: string) {
  return callID(sessionPrefix(session), session.calls.length, digest)
}

const amount = z.number().finite().nonnegative()
const charge = z.strictObject({ input: z.int().nonnegative(), output: z.int().nonnegative(), costUSD: amount.max(modelReservationUSD) })
const hex = z.string().regex(/^[0-9a-f]{64}$/)
const hold = z.strictObject({ conversationID: z.string(), reservationID: z.string(), date: z.iso.date() })
const call = z.strictObject({ id: z.string(), digest: hex, hold })
const attempt = z.discriminatedUnion("phase", [
  call.extend({ phase: z.literal("settled"), charge }),
  call.extend({ phase: z.literal("uncertain") }),
  call.extend({ phase: z.literal("reconciled"), receiptID: z.string().min(1).max(256) }),
])
const lookup = z.strictObject({ prefix: hex, calls: z.array(attempt).min(1).max(repositoryCallLimit) })
const summary = z.strictObject({
  knownUSD: amount, costUSD: amount.nullable(), heldUSD: amount, ledgerSHA256: hex,
  settledCalls: z.int().nonnegative().max(repositoryCallLimit),
})
type Attempt = z.infer<typeof attempt>

export async function confirmedRepositoryCosts(env: Env, actor: AgentRef, session: Session) {
  const name = agentSettingsName(actor)
  if (agentSettingsName(session.actor) !== name || !session.scope.conversationID.startsWith(agentKeyPrefix(actor)) ||
      !session.generation || session.allocation.envelopeUSD !== repositoryEnvelopeUSD) throw invalid()
  const response = await env.SETTINGS.getByName(name).fetch("https://settings" + resultLedgerPath, {
    method: "POST", body: JSON.stringify({ prefix: sessionPrefix(session), calls: session.calls }),
  })
  if (response.status !== 200) throw invalid()
  const result = summary.safeParse(await response.json())
  if (!result.success) throw invalid()
  return result.data
}

const active = hold.extend({ costUSD: z.literal(modelReservationUSD), pricing: z.unknown().optional() })
const retired = hold.extend({
  reason: z.literal("released"), released: z.literal(true), retiredAt: z.int().nonnegative(),
  operatorReceiptID: z.string().min(1).max(256).optional(),
})
const source = charge.extend({
  sourceKind: z.literal("native"), date: z.iso.date(), updatedAt: z.int().nonnegative(),
  reservedUSD: amount.optional(), priceVersion: z.string().optional(),
})
const aggregate = charge.extend({ sourced: z.literal(true), updatedAt: z.int().nonnegative() })

function matchesHold(expected: Attempt["hold"], actual: Attempt["hold"]) {
  return actual.conversationID === expected.conversationID && actual.reservationID === expected.reservationID && actual.date === expected.date
}

function matchesCharge(expected: z.infer<typeof charge>, actual: z.infer<typeof charge>) {
  return actual.costUSD === expected.costUSD && actual.input === expected.input && actual.output === expected.output
}

// Read only this broker's rows. Include one overflow slot so that a truncated
// conversation journal cannot silently discard a charge or an unknown hold.
async function inventory(txn: DurableObjectTransaction, prefix: string) {
  const owner = "provider-" + prefix
  const limit = repositoryCallLimit + 1
  const [holds, retirements, sources] = await Promise.all([
    txn.list({ prefix: "reservation:" + owner, limit }),
    txn.list({ prefix: 'reservation-retired:["' + owner, limit }),
    txn.list({ prefix: 'usage-source:["' + owner, limit }),
  ])
  return { holds, retirements, sources }
}

async function checkUnknownReceipt(txn: DurableObjectTransaction, item: Attempt, receiptID: string) {
  const { conversationID, reservationID, date } = item.hold
  const [owner, receipt] = await Promise.all([
    txn.get(operatorOwnerKey(conversationID, reservationID)), txn.get(operatorReceiptKey(receiptID)),
  ])
  const valid = z.object({
    kind: z.literal("acknowledged_unknown"), receiptID: z.literal(receiptID), sessionID: z.literal(reservationID),
    conversationID: z.literal(conversationID), reservationID: z.literal(reservationID), originDate: z.literal(date),
    actualCostUSD: z.null(), input: z.null(), output: z.null(), acceptUnknownRisk: z.literal(true),
  })
  if (owner !== receiptID || !valid.safeParse(receipt).success) throw invalid()
}

type Inventory = Awaited<ReturnType<typeof inventory>>

function validActiveHold(value: unknown): boolean {
  const parsed = active.safeParse(value)
  if (!parsed.success) return false
  const pricing = parsed.data.pricing
  if (pricing === undefined) return true
  return validHoldPricing(pricing) && pricing.priceVersion === channelPriceVersion &&
    pricing.model === channelModelRef && pricing.kind === "broker-call" && pricing.guarantee === "broker-pre-call" &&
    pricing.basis === "catalog-worst-case-v1" && pricing.worstCaseUSD === channelChargeBoundUSD() &&
    holdPricingCoversCost(pricing, modelReservationUSD)
}

async function verifyUnknown(txn: DurableObjectTransaction, item: Attempt, rows: Inventory, retirement: unknown) {
  const key = "reservation:" + item.hold.conversationID
  if (item.phase === "uncertain" && retirement === undefined) {
    const stored = rows.holds.get(key)
    if (!validActiveHold(stored) || !matchesHold(item.hold, active.parse(stored))) throw invalid()
    rows.holds.delete(key)
    return modelReservationUSD
  }
  // A release can remove the operational hold. It cannot price an unknown send.
  const release = retired.parse(retirement)
  if (!matchesHold(item.hold, release)) throw invalid()
  if (item.phase === "reconciled" && release.operatorReceiptID !== item.receiptID) throw invalid()
  if (release.operatorReceiptID) await checkUnknownReceipt(txn, item, release.operatorReceiptID)
  return 0
}

function matchesSourceEvidence(entry: z.infer<typeof source>): boolean {
  return (entry.reservedUSD === undefined || entry.reservedUSD === modelReservationUSD) &&
    (entry.priceVersion === undefined || entry.priceVersion === channelPriceVersion)
}

function verifySettledCall(item: Extract<Attempt, { phase: "settled" }>, rows: Inventory, retirement: unknown, daily: unknown): number {
  const { date, conversationID, reservationID } = item.hold
  const release = retired.parse(retirement)
  if (release.operatorReceiptID || !matchesHold(item.hold, release)) throw invalid()
  const sourceKey = "usage-source:" + JSON.stringify([conversationID, reservationID, reservationID])
  const entry = source.parse(rows.sources.get(sourceKey))
  rows.sources.delete(sourceKey)
  if (entry.date !== date || !matchesCharge(item.charge, entry) || !matchesCharge(item.charge, aggregate.parse(daily))) throw invalid()
  if (!matchesSourceEvidence(entry)) throw invalid()
  return 0
}

async function verifyCall(txn: DurableObjectTransaction, item: Attempt, rows: Inventory) {
  const { date, conversationID, reservationID } = item.hold
  const key = reservationRetirementKey(conversationID, reservationID)
  const retirement = rows.retirements.get(key)
  rows.retirements.delete(key)
  const daily = await txn.get(`usage:${date}:${conversationID}`)
  if (item.phase !== "settled") {
    if (daily !== undefined) throw invalid()
    return verifyUnknown(txn, item, rows, retirement)
  }
  return verifySettledCall(item, rows, retirement, daily)
}

function checkIdentities({ prefix, calls }: z.infer<typeof lookup>) {
  const unique = new Set(calls.map(item => item.digest))
  if (unique.size !== calls.length) throw invalid()
  calls.forEach((item, index) => {
    const id = callID(prefix, index, item.digest)
    if (item.id !== id || item.hold.reservationID !== id || item.hold.conversationID !== modelReservation(id).conversationID) throw invalid()
    if (item.phase !== "settled" && index !== calls.length - 1) throw invalid()
  })
}

async function snapshot(txn: DurableObjectTransaction, query: z.infer<typeof lookup>) {
  checkIdentities(query)
  const { prefix, calls } = query
  const rows = await inventory(txn, prefix)
  const holds = await Promise.all(calls.map(item => verifyCall(txn, item, rows)))
  if (rows.holds.size || rows.retirements.size || rows.sources.size) throw invalid()
  const settled = calls.filter(item => item.phase === "settled")
  const knownUSD = settled.reduce((total, item) => total + item.charge.costUSD, 0)
  const costUSD = settled.length === calls.length ? knownUSD : null
  const heldUSD = holds.reduce<number>((total, value) => total + value, 0)
  const ledgerSHA256 = hash(calls.map(item => [item.id, item.hold.date, item.phase === "settled" ? item.charge : null]))
  return { knownUSD, costUSD, heldUSD, settledCalls: settled.length, ledgerSHA256 }
}

/** Private, read-only Settings transaction. No dispatch, hold or reconciliation. */
export async function resultLedgerRoute(request: Request, ctx: DurableObjectState) {
  if (!settingsAgent(ctx.id.name) || request.method !== "POST") return new Response(null, { status: 403 })
  try {
    const query = lookup.parse(await request.json())
    return Response.json(await ctx.storage.transaction(txn => snapshot(txn, query)))
  } catch {
    return new Response(null, { status: 409 })
  }
}
